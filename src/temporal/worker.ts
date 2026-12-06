import { join } from 'node:path';
import {
	NativeConnection,
	Worker,
	type WorkerOptions,
} from '@temporalio/worker';
import { createWorkerConnection } from './connection';
import { getTemporalConfig, type TemporalConfig } from './config';
import { getTemporalClient } from './client';
import { type ActivityDeps, makeActivities } from './activities';
import { sentryActivityInterceptors } from './sentry';
import { type ShardAssignment, queuesToPoll } from './shards';

let _workers: Worker[] = [];
let _connection: NativeConnection | null = null;
let _runPromises: Promise<void>[] = [];

/**
 * Promote this build to the deployment's Current Version. The server rejects
 * the request until this worker's pollers have registered, so we retry with a
 * short backoff.
 *
 * Not the cosmetic "routing isn't updated" it looks like: with worker
 * versioning on, a workflow only makes progress on a worker of the version it
 * is assigned to, and AUTO_UPGRADE moves it onto the Current one. Until this
 * request lands, this process is the only worker alive and it is not Current —
 * so every ticket already counting down to an auto-close stops counting, with
 * nothing but this log line to say so. Hence a long retry and an error, rather
 * than fifteen seconds and a warning.
 */
async function setCurrentDeploymentVersion(cfg: TemporalConfig, deps: ActivityDeps): Promise<void> {
	const client = getTemporalClient();
	const request = {
		buildId: cfg.buildId,
		deploymentName: cfg.deploymentName,
		identity: `discord-tickets-${cfg.buildId}`,
		namespace: cfg.namespace,
	};
	// ~10 minutes in total: a second between the early tries, so a healthy start
	// is still instant, then backing off while a struggling server catches up.
	const maxAttempts = 40;
	const backoffMs = (attempt: number): number => Math.min(30_000, 1000 * Math.ceil(attempt / 5));
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			await client.workflowService.setWorkerDeploymentCurrentVersion(request);
			deps.client.log?.success?.(
				'Set current Temporal deployment version to %s.%s',
				cfg.deploymentName,
				cfg.buildId,
			);
			return;
		} catch (err) {
			// Worker Deployments need Temporal server >= 1.27. On anything older
			// the method simply doesn't exist, so the server answers UNIMPLEMENTED
			// and every retry gets the same answer — this used to burn the full 15
			// seconds of the loop on every single startup. Give up immediately.
			if (isUnimplemented(err)) {
				deps.client.log?.info?.(
					'Temporal server does not support Worker Deployments; skipping version promotion',
				);
				return;
			}
			if (attempt === maxAttempts) {
				deps.client.log?.error?.(
					`Could not set current deployment version ${cfg.deploymentName}.${cfg.buildId}: ${(err as Error)?.message ?? err}`,
				);
				deps.client.log?.error?.(
					'Workflows assigned to an older version have no worker polling for them and will not ' +
					'progress until this succeeds. Promote it by hand, or set TEMPORAL_SET_CURRENT_ON_START=false ' +
					'and manage deployment versions yourself.',
				);
				return;
			}
			await new Promise(resolve => setTimeout(resolve, backoffMs(attempt)));
		}
	}
}

/** Whether a gRPC error means the server doesn't implement the method at all. */
function isUnimplemented(err: unknown): boolean {
	// grpc-js status code 12 === UNIMPLEMENTED
	const code = (err as { code?: unknown })?.code;
	if (code === 12) return true;
	return /unimplemented|unknown method|not implemented/i.test(String((err as Error)?.message ?? ''));
}

/**
 * Start the embedded Temporal Worker(s) inside the bot process.
 * TODO: extract this into a standalone worker process/fleet once the bot needs
 * to scale activity execution independently of the gateway (see plan).
 */
export async function startWorker(deps: ActivityDeps, shards?: ShardAssignment): Promise<Worker[]> {
	if (_workers.length > 0) return _workers;
	const cfg = getTemporalConfig();
	const queues = queuesToPoll(cfg.taskQueue, shards);
	// The budgets in `cfg.worker` are for the process, not for each queue.
	const share = (n: number): number => Math.max(1, Math.ceil(n / queues.length));
	// A previous attempt that dialled successfully and then failed further down
	// (Worker.create, a bad bundle) left its connection behind. Startup is
	// retried now, so drop it rather than leaking a native connection per try.
	if (_connection) {
		await _connection.close().catch(() => undefined);
		_connection = null;
	}
	_connection = await createWorkerConnection();

	const activities = makeActivities(deps);
	const baseOptions = {
		activities,
		connection: _connection,
		// Activity-side half of the trace propagation set up in ./sentry.ts.
		// Only `activity` — workflow interceptors would have to live inside the
		// sandboxed bundle, where calling Sentry breaks determinism.
		interceptors: { activity: [sentryActivityInterceptors] },
		namespace: cfg.namespace,
		workflowBundle: { codePath: join(__dirname, 'workflow-bundle.js') },
		// Bound activity concurrency so a 60-min export/import can't monopolise the
		// slots that fast stale/close activities need (one budget per process,
		// split across the queues it polls).
		maxConcurrentActivityTaskExecutions: share(cfg.worker.maxConcurrentActivityTaskExecutions),
		maxConcurrentWorkflowTaskExecutions: share(cfg.worker.maxConcurrentWorkflowTaskExecutions),
		maxCachedWorkflows: share(cfg.worker.maxCachedWorkflows),
		reuseV8Context: cfg.worker.reuseV8Context,
	};

	const created: Worker[] = [];
	try {
		for (const taskQueue of queues) {
			const options: WorkerOptions = {
				...baseOptions,
				taskQueue,
			};
			// Worker Deployments / versioning keyed on the 6-char git SHA. Kept off
			// the typed literal above so minor SDK enum/shape drift can't break the
			// build.
			(options as unknown as { workerDeploymentOptions: unknown }).workerDeploymentOptions = {
				// Old workers are not kept around, so newly-deployed workflows should
				// roll straight onto the latest build rather than pinning to their
				// start version.
				defaultVersioningBehavior: 'AUTO_UPGRADE',
				useWorkerVersioning: true,
				version: {
					buildId: cfg.buildId,
					deploymentName: cfg.deploymentName,
				},
			};
			created.push(await Worker.create(options));
		}
	} catch (err) {
		// A half-started set would poll some queues and not others.
		for (const worker of created) {
			try {
				worker.shutdown();
			} catch {
				// not yet running; its native resources go with the process
			}
		}
		throw err;
	}
	_workers = created;
	_runPromises = created.map(worker => worker.run());
	for (const run of _runPromises) run.catch((err: unknown) => deps.client.log?.error?.(err));

	// Promote this build to Current once its pollers are up (fire-and-forget).
	// The catch is not decoration: `getTemporalClient()` throws when the client
	// has not been initialised, which rejects this promise before the loop's own
	// error handling is ever reached. Routing failures is not worth a crash.
	if (cfg.setCurrentOnStart) {
		void setCurrentDeploymentVersion(cfg, deps).catch((err: unknown) =>
			deps.client.log?.warn?.('Could not set the current Temporal deployment version: %s', (err as Error)?.message ?? err),
		);
	}

	return _workers;
}

/**
 * Whether the embedded workers are actually polling.
 *
 * This used to be `_worker !== null`, which is set once at creation and only
 * cleared by an explicit stopWorker() — so a worker that had since failed still
 * reported healthy. `getState()` reflects the real lifecycle
 * (INITIALIZED / RUNNING / STOPPING / STOPPED / FAILED).
 */
export function isWorkerRunning(): boolean {
	if (_workers.length === 0) return false;
	try {
		return _workers.every(worker => worker.getState() === 'RUNNING');
	} catch {
		// Older SDKs without getState(): fall back to "was created".
		return true;
	}
}

export async function stopWorker(): Promise<void> {
	for (const worker of _workers) worker.shutdown();
	for (const run of _runPromises) {
		try {
			await run;
		} catch {
			// shutdown races are expected
		}
	}
	if (_connection) await _connection.close();
	_workers = [];
	_connection = null;
	_runPromises = [];
}

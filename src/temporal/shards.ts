/**
 * Which task queue a guild's durable work runs on.
 *
 * A workflow's activities, and the child workflows it starts, run on the queue
 * the workflow itself was started on. Starting each guild's workflows on the
 * queue of the shard that holds the guild is therefore all it takes for every
 * activity to land on the process whose gateway can see the guild's channels,
 * and no workflow needs to know about shards.
 *
 * Unsharded, which is the default, the queue is the configured one and nothing
 * here changes the names.
 *
 * Must not import `@temporalio/workflow`: used by the bot process and, through
 * `config.ts`, the bundle's neighbours.
 */

/** The total number of shards across every process; 1 means unsharded. */
export function shardCount(): number {
	const n = Number((process.env.SHARD_COUNT ?? '').trim());
	return Number.isInteger(n) && n > 1 ? n : 1;
}

export function isSharded(): boolean {
	return shardCount() > 1;
}

/**
 * Discord's rule, `(guild_id >> 22) % shard_count`.
 * Duplicated in `src/lib/shards.js`; `scripts/check-shards.js` keeps them equal.
 */
export function shardForGuild(guildId: string, count: number = shardCount()): number {
	if (count <= 1) return 0;
	return Number((BigInt(guildId) >> 22n) % BigInt(count));
}

/** The queue one shard's process polls for its guilds' work. */
export function shardTaskQueue(base: string, shard: number): string {
	return `${base}-shard-${shard}`;
}

/**
 * The queue to start a guild's workflow on.
 *
 * Throws, when sharded, for a workflow started without a guild: that workflow
 * would land on a queue whose process may not hold the guild, and its first
 * activity would fail on a channel it cannot see. Better to fail at the start.
 */
export function queueForGuild(base: string, guildId: string | null | undefined): string {
	const count = shardCount();
	if (count <= 1) return base;
	if (!guildId) throw new Error('A guild id is required to start this workflow when the bot is sharded');
	return shardTaskQueue(base, shardForGuild(guildId, count));
}

/** The shard a queue belongs to, or null for the unsharded and base queues. */
export function shardOfTaskQueue(base: string, queue: string): number | null {
	const prefix = `${base}-shard-`;
	if (!queue.startsWith(prefix)) return null;
	const n = Number(queue.slice(prefix.length));
	return Number.isInteger(n) && n >= 0 ? n : null;
}

/** What this process holds when the bot is sharded. */
export interface ShardAssignment {
	/** The shards this process's gateway holds. */
	ids: number[];
	/** Whether it holds shard 0 and so also serves what is not tied to a guild. */
	primary: boolean;
}

/**
 * The queues this process polls.
 *
 * Unsharded, the one configured queue, as before. Sharded, one per shard held,
 * where that shard's guilds' workflows and activities run, plus the configured
 * queue on the process holding shard 0, for the schedules that are not tied to
 * a guild (stats, the update check, retention).
 */
export function queuesToPoll(base: string, shards?: ShardAssignment): string[] {
	if (!isSharded() || !shards) return [base];
	const queues = shards.ids.map(id => shardTaskQueue(base, id));
	if (shards.primary) queues.push(base);
	return queues;
}

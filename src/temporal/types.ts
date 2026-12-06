/**
 * Shared input/output types for workflows and activities.
 * No runtime imports: safe for both the sandbox and the gateway.
 */

export interface CloseTicketInput {
	ticketId: string;
	/** Discord user id that requested the close, or null for automated closes. */
	closedBy?: string | null;
	reason?: string | null;
	/** When true, lock the channel/thread instead of deleting it. */
	lock?: boolean;
}

export interface StaleTicketInput {
	ticketId: string;
	guildId: string;
	/** Epoch ms of the last known activity, used to seed the inactivity timer. */
	lastActivityAt: number;
	/** Carried across Continue-As-New. */
	signalCount?: number;
}

/** Args for the `reconfigureStale` Update (live guild-setting change). */
export interface ReconfigureStaleInput {
	/** New inactivity threshold in ms; <= 0 disables and stops the workflow. */
	staleAfterMs: number;
}

/** State exposed by the `getStaleState` Query. */
export interface StaleState {
	phase: 'waiting' | 'warned' | 'closing-soon' | 'done';
	lastActivityAt: number;
	/** Epoch ms the ticket is scheduled to auto-close, or null if not yet warned. */
	closeAt: number | null;
	staleAfterMs: number;
}

/**
 * What one pass of the stale sweep had to put right.
 *
 * Every number here counts a ticket the per-ticket timers should already have
 * dealt with, so anything other than zero means one of them stopped: a stale
 * workflow that failed or was terminated, a deadline that passed while no
 * worker was polling, or a ticket opened while Temporal was unreachable.
 */
export interface StaleSweepResult {
	/** Overdue tickets handed to a close (or reopen-window) workflow. */
	closed: number;
	/** Tickets left sitting past the end of their reopen grace window. */
	pendingClosed: number;
	/** Inactive tickets whose stale workflow was no longer running. */
	rearmed: number;
	/** The per-pass action cap was reached and more tickets are still waiting. */
	truncated: boolean;
}

export interface BulkCloseInput {
	ticketIds: string[];
	closedBy?: string | null;
	reason?: string | null;
	lock?: boolean;
	/** Max concurrent child close workflows. */
	concurrency?: number;
}

export interface BulkCloseResult {
	closed: number;
	failed: number;
}

export interface ReopenWindowInput {
	ticketId: string;
	guildId: string;
	/** Grace-window length in ms before the ticket is terminally closed. */
	windowMs: number;
	closedBy?: string | null;
	reason?: string | null;
	/** When true, lock (don't delete) at terminal close. */
	lock?: boolean;
}

/**
 * Why a reopen attempt ended the way it did.
 *
 * `no_window` and `unavailable` both mean "not reopened", but they are not the
 * same thing to a user: one says the ticket is gone for good, the other says to
 * try again in a minute. Collapsing them into a boolean is what let a Temporal
 * outage answer the reopen button with "the reopen window has expired".
 */
export type ReopenOutcome = 'reopened' | 'no_window' | 'unavailable';

/** State exposed by the `getReopenState` Query. */
export interface ReopenState {
	/** Epoch ms the grace window ends and the ticket is terminally closed. */
	closeAt: number;
	reopened: boolean;
}

export interface CascadeCloseUserInput {
	guildId: string;
	userId: string;
	reason?: string | null;
}

export interface ExportGuildInput {
	guildId: string;
	/** Absolute path the ZIP should be written to. */
	outputPath: string;
	requestedBy?: string | null;
}

/** State exposed by the `getExportState` Query. */
export interface ExportState {
	/** True once the ZIP is complete and waiting to be downloaded. */
	ready: boolean;
	path: string;
}

/**
 * A guild's export as the dashboard sees it. `none` covers both "never ran"
 * and "ran, was downloaded or expired": either way there is nothing to fetch.
 */
export type ExportStatus =
	| { state: 'none' }
	| { state: 'running' }
	| { state: 'ready'; path: string }
	| { state: 'failed' };

export interface ImportGuildInput {
	guildId: string;
	/** Absolute path of the uploaded archive to import. */
	archivePath: string;
	requestedBy?: string | null;
	/**
	 * Another ticket bot's export (a key of `SOURCES` in `lib/importers`). Unset
	 * is this bot's own archive, which replaces the guild; a source adds to it.
	 */
	source?: string;
	/** Further archives of the same export, such as Tickets' transcripts. */
	extraArchivePaths?: string[];
}

export interface ImportSummary {
	imported: number;
	skipped: number;
	/** Categories created for the source's panels. */
	categories: number;
	/** Things in the source that were left out, one line each. */
	warnings: string[];
}

export interface GenerateTranscriptInput {
	ticketId: string;
}

export interface JobResult {
	ok: boolean;
	message?: string;
}

/**
 * A parked automation run.
 *
 * Ids only, never a discord.js object, a Map, a Set or a Date. This crosses
 * the Temporal boundary as JSON and may sit there for days, and
 * `scripts/check-automations.js` asserts the round trip is lossless.
 */
export interface AutomationRunState {
	runId: string;
	automationId: number;
	/** The automation's short key, so a button it posts can point back at it. */
	automationKey: string | null;
	guildId: string;
	triggerType: string;
	actorId: string | null;
	ticketId: string | null;
	/** The run's *current* channel: an action that provides one rewrites this. */
	channelId: string | null;
	messageId: string | null;
	/** Where `messageId` lives, which `channelId` no longer implies. */
	messageChannelId: string | null;
	selection: string[] | null;
	vars: Record<string, unknown>;
	depth: number;
	stepsUsed: number;
	/** Nodes already executed, so a resumed run keeps the at-most-once rule. */
	executed: string[];
	/** Node ids still to run. */
	queue: string[];
	trace: unknown[];
}

export interface AutomationRunInput {
	runId: string;
	automationId: number;
	guildId: string;
	state: AutomationRunState;
	/** How long to sleep before resuming. */
	waitMs: number;
}

export interface AutomationResumeResult {
	status: string;
	/** Present only when the run hit another `flow.wait`. */
	waitMs?: number;
	state?: AutomationRunState;
}

export interface AutomationCronInput {
	automationId: number;
	guildId: string;
	/** Which `trigger.schedule.cron` node in the graph this schedule belongs to. */
	nodeId: string;
}

/**
 * A rename that Discord's rate limit would not let us do now.
 *
 * Carries **no name**, only the ticket and when a slot frees up. The activity
 * recomputes the managed name from the database when it fires, which is
 * strictly stronger than "the latest desired name wins": if the ticket was
 * claimed, re-prioritised, moved, given a different emoji override, or its
 * category's emoji settings changed while the rename was parked, the one rename
 * that happens is correct for the state at that moment. Two deferred renames
 * for one channel cannot disagree, because neither carries an opinion.
 */
export interface DeferredRenameInput {
	ticketId: string;
	guildId: string;
	/** Epoch ms: the earliest the rename budget will have a slot. */
	notBefore: number;
}

/**
 * A rename owed to the waiting-on-staff status having flipped.
 *
 * Separate from `DeferredRenameInput` because the two wait for different
 * things: a deferral waits for the *rate limit* to free a slot, this waits out
 * a conversation. Keeping them apart is not tidiness: they must not share a
 * workflow id, because `deferredRenameWorkflow`'s signal handler only ever
 * pulls its deadline *earlier*, so a debounce arriving while a deferral is
 * parked would be silently dropped, and vice versa.
 *
 * Carries no status, for the same reason `DeferredRenameInput` carries no name:
 * the activity recomputes from the row when it fires, so a debounce and a
 * deferral racing over one channel cannot disagree: whichever lands first
 * makes the other a no-op.
 */
export interface AwaitingRenameInput {
	ticketId: string;
	guildId: string;
	/** Epoch ms: when the conversation is assumed to have settled. */
	notBefore: number;
}

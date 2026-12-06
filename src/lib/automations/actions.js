/**
 * The node runners: what each node type actually *does*.
 *
 * Keyed by node type and handed to the interpreter, which never imports them
 * directly — that indirection is what lets `check-automations.js` drive the
 * whole state machine with stubs.
 *
 * ## The contract
 *
 * A runner returns `{handle?, status?, reason?}`:
 *   - `handle` picks which edges to follow. Omitted ⇒ the node's first output.
 *   - `status` is `'ok'` unless the node deliberately did nothing, in which case
 *     `'skip'` with a `reason`. A run whose actions all skipped is `SKIPPED`,
 *     not `SUCCESS`, and that distinction is the whole value of the run log.
 *   - Throwing means the branch stops (or continues, for the nodes that declare
 *     `onError: 'continue'`). Throw for faults; return a skip for outcomes.
 *
 * The difference matters: a member with DMs closed is a *skip*, because nothing
 * is wrong and there is nothing to fix. Missing ManageRoles is also a skip, but
 * one whose reason names the permission — the run log is where an admin finds
 * out why their automation quietly did nothing.
 */

const { LIMITS } = require('./errors');
const { logAutomationEvent } = require('../logging');
const { resolveEmoji } = require('../emoji');
const {
	buildMessage,
	substitute,
} = require('../components-v2');
const { resolveGuildChannel } = require('../misc');
const { pools } = require('../threads');
const {
	hasStarter, usesLayout,
} = require('./registry');
const {
	PARTICIPANT_ALLOW,
	createChannel,
	findThreadByName,
	resolveName,
} = require('../tickets/channels');
const temporal = require('../temporal');
const transcripts = require('../tickets/transcript-html');
const {
	ActionRowBuilder,
	AttachmentBuilder,
	ButtonBuilder,
	ButtonStyle,
	MessageFlags,
	RESTJSONErrorCodes,
} = require('discord.js');
const {
	addRole,
	automationCustomId,
	banMember,
	kickMember,
	removeRole,
} = require('./discord');
const {
	addTicketMember,
	moveTicket,
	recordTicketChannel,
	removeTicketMember,
	renameTicket,
	setPriority,
	setSlowmode,
	setTicketEmoji,
} = require('../tickets/mutations');
const { evaluateClauses } = require('./conditions');

/**
 * Discord's attachment ceiling on an unboosted server.
 *
 * A flat conservative number rather than the guild's actual tier limit: a
 * transcript refused on upload has already cost a render and a storage read,
 * and "too_large" in the run log is a better answer for an admin than a
 * gateway error.
 */
const TRANSCRIPT_LIMIT = 8 * 1024 * 1024;

const skip = reason => ({
	reason,
	status: 'skip',
});

/**
 * Fill in `{name}`, `{num}` and friends.
 *
 * Reuses the layout substitution rather than inventing a second syntax, so the
 * placeholders an admin already knows from panels and opening messages mean the
 * same thing in an automation.
 *
 * Async because `{opener}` and `{num}` come from the ticket rather than from the
 * trigger — `ctx.varsFor` only reads it when the text asks for them. `{name}` is
 * whoever set the run off, which on a button press is the staff member who
 * pressed it; `{opener}` is who the ticket belongs to.
 */
const render = async (content, ctx) => {
	const text = String(content ?? '');
	return substitute(text, await ctx.varsFor(text));
};

/**
 * The audit log line a ban or a kick is recorded under.
 *
 * Trimmed to Discord's 512 characters *after* substitution, not before: the
 * validator caps what an admin types, but `{opener}` and friends expand at run
 * time, and an over-long reason is a rejected API call rather than a truncated
 * one — which would read as the ban simply not happening.
 */
async function auditReason(node, ctx) {
	const text = node.params?.reason ? (await render(node.params.reason, ctx)).slice(0, 512) : '';
	return text || `Automation ${ctx.automationKey ?? ''}`.trim();
}

/** What Discord says when an interaction token is past its 15 minutes. */
const EXPIRED_INTERACTION = [
	RESTJSONErrorCodes.UnknownInteraction,
	RESTJSONErrorCodes.InvalidWebhookToken,
];

const BUTTON_STYLES = {
	danger: ButtonStyle.Danger,
	primary: ButtonStyle.Primary,
	secondary: ButtonStyle.Secondary,
	success: ButtonStyle.Success,
};

/**
 * Turn a legacy-format button list into an action row.
 *
 * This is what lets one automation hand the member a button that starts
 * another: "ticket opened -> post a button", then "button pressed -> add a
 * role". The custom_id is the same one `src/buttons/auto.js` parses, and the
 * same one the layout renderer produces — the two formats differ in how the
 * button is *authored*, never in what Discord receives.
 *
 * Returns an empty array when there are no buttons, so the caller can spread it
 * into `components` unconditionally.
 */
async function buildButtons(node, ctx) {
	const specs = Array.isArray(node.params?.buttons) ? node.params.buttons : [];
	if (specs.length === 0) return [];

	const buttons = [];
	for (const spec of specs.slice(0, LIMITS.messageButtons)) {
		if (!(spec.nodeId ? ctx.automationKey : spec.automationKey)) continue;
		// An in-graph button carries this automation's own key plus the node,
		// so pressing it comes back to the right branch of the right graph.
		const button = new ButtonBuilder()
			.setCustomId(spec.nodeId
				? automationCustomId(ctx.automationKey, spec.nodeId)
				: automationCustomId(spec.automationKey))
			.setStyle(BUTTON_STYLES[spec.style] ?? ButtonStyle.Primary)
			.setLabel((await render(spec.label, ctx)).slice(0, 80));
		const emoji = spec.emoji ? resolveEmoji(spec.emoji) : null;
		if (emoji) button.setEmoji(emoji);
		buttons.push(button);
	}
	if (buttons.length === 0) return [];

	return [new ActionRowBuilder().addComponents(buttons)];
}

/**
 * Render an `action.message.*` node's stored layout into a message payload.
 *
 * The same renderer panels and opening messages use, so a rich automation
 * message gets containers, images, sections and the whole button model for
 * free — one button implementation in the codebase, two ways of authoring one.
 *
 * Substitution variables are resolved once for the whole document: `ctx.varsFor`
 * only touches the database when the text actually references `{opener}` or
 * `{num}`, and asking it about the serialised layout keeps that property while
 * covering every string in it.
 *
 * @param {'message'|'ephemeral'|'dm'} kind
 * @returns {Promise<{components: Array, flags: number}>}
 */
async function renderLayout(client, node, ctx, kind) {
	const layout = node.params?.layout;
	const settings = await ctx.getSettings();
	const guild = await ctx.getGuild();

	// Only paid for when the layout actually holds a ticket button; both
	// resolutions are memoised for the length of the run.
	const needsCategories = /"kind"\s*:\s*"ticket"/.test(JSON.stringify(layout ?? ''));
	const enabled = await client.automations.getForGuild(ctx.guildId).catch(() => null);

	const payload = buildMessage(layout, {
		// A button that continues this graph carries the automation's own key, so
		// pressing it comes back to the right branch of the right graph.
		automationKey: ctx.automationKey,
		automations: enabled ? new Set(enabled.map(a => a.key)) : null,
		categories: needsCategories ? await ctx.getCategories() : new Map(),
		getMessage: client.i18n.getLocale(settings?.locale),
		guild: {
			footer: settings?.footer ?? null,
			iconURL: guild?.iconURL() ?? null,
			primaryColour: settings?.primaryColour ?? null,
		},
		kind,
		vars: await ctx.varsFor(JSON.stringify(layout ?? '')),
	});

	return {
		components: payload.components,
		flags: payload.flags,
	};
}

/**
 * One message node's payload, in whichever format it was authored.
 *
 * `allowedMentions` is deliberately not taken from `buildMessage` — that
 * derivation is for opening messages, which know their ping roles. Each caller
 * supplies the rule its own code has always used, because a Components v2
 * message has no `content` for Discord to derive mention parsing from and
 * getting it wrong means either silently inert role pings or newly-noisy ones.
 *
 * @param {'message'|'ephemeral'|'dm'} kind
 * @returns {Promise<{content?: string, components: Array, flags?: number}>}
 */
async function renderMessage(client, node, ctx, kind) {
	if (usesLayout(node.params)) return renderLayout(client, node, ctx, kind);
	return {
		components: kind === 'dm' ? [] : await buildButtons(node, ctx),
		content: await render(node.params.content, ctx),
	};
}

/**
 * What each access preset actually grants.
 *
 * Kept here rather than in the registry because the registry is a schema and has
 * no business knowing Discord's permission names.
 */
const ACCESS_ALLOW = {
	manage: [...PARTICIPANT_ALLOW, 'ManageMessages'],
	read: ['ViewChannel', 'ReadMessageHistory'],
	write: PARTICIPANT_ALLOW,
};

/**
 * How close to Discord's 500-channel guild cap a create node will go.
 *
 * `LIMITS.steps` bounds one run, not the rate of runs: "a message is posted ->
 * create a channel" is a channel per message. Stopping short of the cap leaves a
 * server room to keep working while somebody notices.
 */
const CHANNEL_CEILING = 480;

/** Who a create node lets into what it makes, as ids. */
async function resolveAccess(node, ctx) {
	const roleIds = new Set(node.params?.roleIds ?? []);
	const userIds = new Set();

	if (node.params?.includeStaff || node.params?.includeOpener) {
		// One lookup for both: `getTicket` is memoised for the run anyway, and
		// reading it twice would only look like two different dependencies.
		const ticket = await ctx.getTicket();
		if (node.params.includeStaff) for (const id of ticket?.category?.staffRoles ?? []) roleIds.add(id);
		if (node.params.includeOpener && ticket?.createdById) userIds.add(ticket.createdById);
	}
	if (node.params?.includeActor && ctx.actorId) userIds.add(ctx.actorId);

	return {
		allow: ACCESS_ALLOW[node.params?.access] ?? ACCESS_ALLOW.write,
		roleIds: [...roleIds],
		userIds: [...userIds],
	};
}

/**
 * Bind a channel a node just made to the rest of the run, and to the ticket.
 *
 * The recording is best-effort: the channel exists either way, and a run that
 * fails here because the ticket row moved underneath it would be worse than one
 * that leaves a channel behind. It is skipped entirely when the run has no
 * ticket, which is a no-op rather than a misconfiguration.
 */
async function bindCreatedChannel(client, node, ctx, channel) {
	ctx.setChannel(channel);
	if (!ctx.ticketId || node.params?.cleanUpOnClose === false) return;
	await recordTicketChannel(client, ctx.ticketId, channel.id).catch(() => null);
}

/**
 * Post into the thread that already carries this name, if there is one.
 *
 * "We already have threads with the user id as the title" — a forum used as a
 * per-member record. Without this, an automation that renders `{userid}` into a
 * post name opens a second post beside the first every time it runs.
 *
 * The message goes in as an ordinary message rather than as a starter, because
 * the post already has one. An archived post is unarchived first: Discord
 * refuses a message to an archived thread, and a per-member record is archived
 * most of the time it is looked for.
 *
 * The reused thread is **not** recorded for clean-up on close. It existed before
 * this run and will outlive it; deleting somebody's record because a ticket
 * closed is the one outcome worse than a duplicate post.
 *
 * @returns {Promise<?object>} the outcome to return, or null to carry on and create
 */
async function reuseExistingThread(client, node, ctx, {
	name, parent,
}) {
	if (!node.params?.reuseExisting || !parent) return null;

	const existing = await lookupThread(node, {
		name,
		parent,
	});
	if (!existing) return null;

	if (existing.archived) {
		const unarchived = await existing.setArchived(false).catch(error => {
			client.log?.warn?.('Could not unarchive %s: %s', existing.id, error?.message ?? error);
			return null;
		});
		if (!unarchived) return skip('thread_archived');
	}

	const message = await starterMessage(client, node, ctx);
	if (message) await existing.send(message);

	ctx.setChannel(existing);
	return { reason: 'reused_existing' };
}

/** The first message a create node posts, or null when it was left empty. */
async function starterMessage(client, node, ctx) {
	if (!hasStarter(node.params)) return null;
	return {
		// Same rule as `action.message.send`: a Components v2 message has no
		// `content` for Discord to derive mention parsing from.
		allowedMentions: { parse: ['users', 'roles'] },
		...await renderMessage(client, node, ctx, 'message'),
	};
}

/**
 * Find an existing thread or forum post by name.
 *
 * A thin wrapper so the lookup-only node and the create nodes' `reuseExisting`
 * flag agree on what "the same name" means. `includeArchived` defaults to true
 * because a forum used as a per-member record is archived most of the time it
 * is looked for; only the lookup node exposes the choice.
 */
async function lookupThread(node, {
	name, parent,
}) {
	if (!parent) return null;
	return findThreadByName({
		includeArchived: node.params?.includeArchived !== false,
		name,
		parent,
	});
}

/** Resolve what a thread node hangs its thread from. */
async function resolveThreadParent(node, ctx) {
	switch (node.params?.target) {
	case 'channel':
		// Guild-scoped for the reason `resolveGuildChannel` documents: an id from
		// an admin's request would otherwise resolve into any server the bot is in.
		return resolveGuildChannel(ctx.client, ctx.guildId, node.params.parentId);
	case 'triggerChannel':
		return ctx.getChannel();
	default:
		return ctx.getTicketChannel();
	}
}

/** Resolve where `action.message.send` should post. */
async function resolveTarget(node, ctx) {
	switch (node.params?.target) {
	case 'channel':
		// Scoped to the automation's own guild: `client.channels` covers every
		// guild the bot is in, so this used to be a way to have the bot post
		// admin-authored content into somebody else's server.
		return resolveGuildChannel(ctx.client, ctx.guildId, node.params.channelId);
	case 'triggerChannel':
		return ctx.getChannel();
	default:
		return ctx.getTicketChannel();
	}
}

/**
 * Build the runner map.
 *
 * @param {import('../../client')} client
 * @param {(automationKey: string, ctx: object) => Promise<void>} runNested used
 *   by `action.automation.run`; injected to avoid a cycle with the manager.
 */
function makeRunners(client, runNested) {
	/** Every action is a no-op in dry-run mode, so `POST .../test` is safe to press. */
	const real = fn => async (node, ctx) => (ctx.dryRun ? { reason: 'dry_run' } : fn(node, ctx));

	return {

		/* ── flow ────────────────────────────────────────────────────────────── */

		'flow.if': async (node, ctx) => ({ handle: (await evaluateClauses(node.params, ctx)) ? 'true' : 'false' }),
		'flow.noop': async () => ({}),
		'flow.stop': async node => ({
			reason: node.params?.reason || undefined,
			status: 'stop',
		}),
		// `flow.wait` is never called: the interpreter intercepts durable nodes
		// before dispatching. Present so the map is total.
		'flow.wait': async () => ({}),

		/* ── conditions ──────────────────────────────────────────────────────── */

		'condition.filter': async (node, ctx) => ({ handle: (await evaluateClauses(node.params, ctx)) ? 'true' : 'false' }),

		/* ── triggers ────────────────────────────────────────────────────────── */

		// The trigger has already happened by the time the run starts; executing
		// it is just the entry point.
		...Object.fromEntries(
			['ticket.created',
				'ticket.claimed',
				'ticket.released',
				'ticket.closeRequested',
				'ticket.closed',
				'ticket.reopened',
				'ticket.stale',
				'ticket.feedback',
				'ticket.priorityChanged',
				'ticket.moved',
				'ticket.memberAdded',
				'button.pressed',
				'menu.selected',
				'message.created',
				'bot.command',
				'member.joined',
				'member.left',
				'member.roleAdded',
				'member.roleRemoved',
				'schedule.cron'].map(name => [`trigger.${name}`, async () => ({})]),
		),

		/* ── roles ───────────────────────────────────────────────────────────── */

		'action.role.add': real(async (node, ctx) => {
			const member = await ctx.resolveSubject(node.params.subject);
			if (!member) return skip('unknown_member');
			const result = await addRole(client, {
				guildId: ctx.guildId,
				reason: 'Automation',
				roleId: node.params.roleId,
				userId: member.id,
			});
			return result.ok ? { reason: result.reason } : skip(result.reason);
		}),

		'action.role.remove': real(async (node, ctx) => {
			const member = await ctx.resolveSubject(node.params.subject);
			if (!member) return skip('unknown_member');
			const result = await removeRole(client, {
				guildId: ctx.guildId,
				reason: 'Automation',
				roleId: node.params.roleId,
				userId: member.id,
			});
			return result.ok ? { reason: result.reason } : skip(result.reason);
		}),

		/* ── moderation ──────────────────────────────────────────────────────── */

		// Both skip on every precondition rather than throwing. A member the bot
		// outranks, a staff member the guard caught, someone already banned:
		// nothing is broken and nothing downstream depended on them being gone, so
		// the branch carries on and the run log carries the reason. Every refusal
		// these two can hit is listed in `checkModeration`.

		'action.member.ban': real(async (node, ctx) => {
			const member = await ctx.resolveSubject(node.params.subject);
			if (!member) return skip('unknown_member');
			const result = await banMember(client, {
				deleteMessageSeconds: Number(node.params.deleteMessageSeconds ?? 0),
				guildId: ctx.guildId,
				// Absent means on: a graph saved before this field existed, or one
				// whose author never touched it, must get the safe behaviour.
				protectStaff: node.params.protectStaff !== false,
				reason: await auditReason(node, ctx),
				userId: member.id,
			});
			return result.ok ? { reason: result.reason } : skip(result.reason);
		}),

		'action.member.kick': real(async (node, ctx) => {
			const member = await ctx.resolveSubject(node.params.subject);
			if (!member) return skip('unknown_member');
			const result = await kickMember(client, {
				guildId: ctx.guildId,
				protectStaff: node.params.protectStaff !== false,
				reason: await auditReason(node, ctx),
				userId: member.id,
			});
			return result.ok ? { reason: result.reason } : skip(result.reason);
		}),

		/* ── channels ────────────────────────────────────────────────────────── */

		// The one place in this file that throws where everything else would skip.
		// A skip continues the branch (see `runtime.js`), which would leave the
		// run's `channel` pointing at whatever the trigger supplied — so the next
		// "send a message to the channel this happened in" would post content
		// meant for a private channel into a public one. `action.role.add` can
		// skip because nothing downstream depends on the role; a node that
		// `provides` cannot. Throwing also records the run as FAILED with the
		// reason, which is what an admin needs; a SKIPPED run reads as "nothing
		// to do".
		'action.channel.create': real(async (node, ctx) => {
			const guild = await ctx.getGuild();
			// The bot left the guild mid-run. Nothing is wrong and nothing is
			// fixable, which is the definition of a skip.
			if (!guild) return skip('unknown_guild');
			if (guild.channels.cache.size >= CHANNEL_CEILING) throw new Error('the server is near its channel limit');

			const result = await createChannel(client, {
				access: await resolveAccess(node, ctx),
				everyoneDenied: node.params?.private !== false,
				guild,
				message: await starterMessage(client, node, ctx),
				mode: 'CHANNEL',
				name: { text: await render(node.params.name, ctx) },
				parentId: node.params?.parentId ?? null,
				rateLimitPerUser: Math.round((node.params?.slowmode ?? 0) / 1000),
				reason: `Automation ${ctx.automationKey ?? ''}`.trim(),
				topic: node.params?.topic ? await render(node.params.topic, ctx) : null,
			});
			if (!result.ok) throw new Error(`could not create the channel: ${result.reason}`);

			await bindCreatedChannel(client, node, ctx, result.channel);
			return { reason: result.reason };
		}),

		// Same failure convention as the channel node above, and for the same
		// reason: both hand a channel to whatever comes next.
		'action.channel.createThread': real(async (node, ctx) => {
			const guild = await ctx.getGuild();
			if (!guild) return skip('unknown_guild');

			const parent = await resolveThreadParent(node, ctx);
			// A ticket closed between the trigger and this step, or a channel an
			// admin deleted. Nothing is fixable, so the branch stops rather than
			// carrying on with the wrong channel bound.
			if (!parent) throw new Error('could not create the thread: no_parent');

			const name = resolveName({ text: await render(node.params.name, ctx) });
			// A thread asked for on a thread is created beside it, so that is where
			// an existing one of the same name would be too.
			const reused = await reuseExistingThread(client, node, ctx, {
				name,
				parent: parent.isThread?.() ? parent.parent : parent,
			});
			if (reused) return reused;

			const result = await createChannel(client, {
				access: await resolveAccess(node, ctx),
				everyoneDenied: node.params?.private !== false,
				guild,
				message: await starterMessage(client, node, ctx),
				mode: 'THREAD',
				name: { text: name },
				parentId: parent.id,
				rateLimitPerUser: Math.round((node.params?.slowmode ?? 0) / 1000),
				reason: `Automation ${ctx.automationKey ?? ''}`.trim(),
				thread: {
					autoArchiveDuration: node.params?.autoArchive ?? 10080,
					climbToParent: node.params?.climbToParent !== false,
					invitable: false,
					private: node.params?.private !== false,
				},
			});
			if (!result.ok) throw new Error(`could not create the thread: ${result.reason}`);

			await bindCreatedChannel(client, node, ctx, result.channel);
			return { reason: result.reason };
		}),

		'action.channel.createForumPost': real(async (node, ctx) => {
			const guild = await ctx.getGuild();
			if (!guild) return skip('unknown_guild');

			const name = resolveName({ text: await render(node.params.name, ctx) });
			const reused = await reuseExistingThread(client, node, ctx, {
				name,
				parent: resolveGuildChannel(ctx.client, ctx.guildId, node.params?.parentId),
			});
			if (reused) return reused;

			const result = await createChannel(client, {
				guild,
				// Not optional here: a forum post is its first message, which is
				// why the node's schema requires one.
				message: await starterMessage(client, node, ctx),
				mode: 'FORUM',
				name: { text: name },
				parentId: node.params?.parentId ?? null,
				rateLimitPerUser: Math.round((node.params?.slowmode ?? 0) / 1000),
				reason: `Automation ${ctx.automationKey ?? ''}`.trim(),
			});
			if (!result.ok) throw new Error(`could not create the forum post: ${result.reason}`);

			await bindCreatedChannel(client, node, ctx, result.channel);
			return { reason: result.reason };
		}),

		// Deliberately not wrapped in `real()`. Every other action is, because a
		// test run must not change the server, but this one only reads: letting it
		// run for real is what makes the test button tell the truth about which
		// branch a graph takes. Wrapped, a dry run returns no handle, so the
		// interpreter would fall to the first output and every test would report
		// "found" with no variables set.
		'action.channel.findThread': async (node, ctx) => {
			const parent = await resolveThreadParent(node, ctx);
			// Unlike the create nodes, a missing parent is a skip rather than a
			// throw: this node binds nothing, so there is no wrong channel left
			// behind for the next step to post into.
			if (!parent) {
				return {
					...skip('no_parent'),
					handle: 'notFound',
				};
			}

			const name = resolveName({ text: await render(node.params.name, ctx) });
			const found = await lookupThread(node, {
				name,
				// A thread cannot hold a thread, so a lookup asked for on one looks
				// beside it, which is where `createThread` would have put it.
				parent: parent.isThread?.() ? parent.parent : parent,
			});
			if (!found) {
				return {
					...skip('not_found'),
					handle: 'notFound',
				};
			}

			// Variables, not `provides: ['channel']`: see the registry entry. These
			// are declared in `lib/placeholders.js` as well, because `substitute`
			// only expands tokens the table knows about, so setting them here alone
			// would post `{threadurl}` literally.
			ctx.vars.threadid = found.id;
			ctx.vars.threadname = found.name ?? '';
			ctx.vars.threadurl = `https://discord.com/channels/${ctx.guildId}/${found.id}`;
			return { reason: 'found' };
		},

		/* ── messages ────────────────────────────────────────────────────────── */

		'action.message.send': real(async (node, ctx) => {
			const channel = await resolveTarget(node, ctx);
			if (!channel?.send) return skip('unknown_channel');
			await channel.send({
				// A Components v2 message has no `content`, so mention parsing is
				// not derived from anything — without this, a role ping in a rich
				// message is inert and the staff it names are never notified. The
				// legacy format has always passed the same rule.
				allowedMentions: { parse: ['users', 'roles'] },
				...await renderMessage(client, node, ctx, 'message'),
			});
			return {};
		}),

		'action.message.dm': real(async (node, ctx) => {
			const settings = await ctx.getSettings();
			// A guild that turned DMs off means it, even for automations.
			if (settings?.disableDMs) return skip('dms_disabled');
			const member = await ctx.resolveSubject(node.params.subject);
			if (!member) return skip('unknown_member');
			if (await ctx.isDmOptedOut(member.id)) return skip('dm_opted_out');
			await member.send(await renderMessage(client, node, ctx, 'dm'));
			return {};
		}),

		'action.message.reply': real(async (node, ctx) => {
			const payload = await renderMessage(client, node, ctx, 'message');
			// The tickbox is only meaningful against an interaction: a plain
			// message has no private channel to answer in.
			const priv = node.params?.ephemeral !== false;

			// A button or menu trigger has already acknowledged the interaction —
			// the handler must, inside 3 seconds — so this fills that reply in.
			if (ctx.interaction) {
				try {
					const pending = ctx.interaction.deferred && !ctx.interaction.replied;
					if (priv && pending && ctx.interaction.ephemeral) {
						await ctx.interaction.editReply(payload);
					} else if (priv) {
						await ctx.interaction.followUp({
							...payload,
							flags: (payload.flags ?? 0) | MessageFlags.Ephemeral,
						});
					} else {
						// The handler's ephemeral "working on it" would otherwise sit
						// there spinning forever, because nothing else will fill it in.
						if (pending && ctx.interaction.ephemeral) await ctx.interaction.deleteReply().catch(() => null);
						await ctx.interaction.followUp(payload);
					}
				} catch (error) {
					if (EXPIRED_INTERACTION.includes(error?.code)) return skip('interaction_expired');
					throw error;
				}
				return {};
			}

			const message = await ctx.getMessage();
			if (!message?.reply) return skip('nothing_to_reply_to');
			await message.reply({
				allowedMentions: { repliedUser: false },
				...payload,
			});
			return {};
		}),

		'action.message.ephemeral': real(async (node, ctx) => {
			// Never serialized, so a run that parked on a `flow.wait` has lost it —
			// and the 15-minute token would have expired anyway.
			if (!ctx.interaction) return skip('no_interaction');
			// Buttons here are how a confirmation is built: a private "are you
			// sure?" whose Yes and No each start their own button trigger.
			const payload = await renderMessage(client, node, ctx, 'ephemeral');
			try {
				// The trigger handler already opened an ephemeral reply with
				// `deferReply`, so the first private node fills that in and any
				// later one follows up. After `ack: 'none'` there is no deferred
				// reply to fill in — `ephemeral` is false — so it follows up too.
				if (ctx.interaction.ephemeral && ctx.interaction.deferred && !ctx.interaction.replied) {
					await ctx.interaction.editReply(payload);
				} else {
					await ctx.interaction.followUp({
						...payload,
						flags: (payload.flags ?? 0) | MessageFlags.Ephemeral,
					});
				}
			} catch (error) {
				// A run slower than the token is an outcome the log should name,
				// not a fault: there is nothing an admin could fix in the graph.
				if (EXPIRED_INTERACTION.includes(error?.code)) return skip('interaction_expired');
				throw error;
			}
			return {};
		}),

		'action.message.react': real(async (node, ctx) => {
			const message = await ctx.getMessage();
			if (!message?.react) return skip('unknown_message');
			await message.react(resolveEmoji(node.params.emoji) ?? node.params.emoji);
			return {};
		}),

		/* ── tickets ─────────────────────────────────────────────────────────── */

		'action.ticket.close': real(async (node, ctx) => {
			const ticket = await ctx.getTicket();
			if (!ticket?.open) return skip('not_open');
			// Closing is already durable, so this hands off rather than doing it
			// inline — the run does not wait for the transcript to be written.
			await temporal.startCloseTicket({
				closedBy: null,
				guildId: ctx.guildId,
				reason: node.params.reason ? await render(node.params.reason, ctx) : null,
				ticketId: ticket.id,
			});
			return {};
		}),

		// Signal-only, deliberately. `client.tickets.reopen()` is self-contained and
		// Temporal-free, but calling it directly would reopen the ticket out from
		// under the grace-window workflow, which keeps waiting and then terminally
		// closes the ticket anyway when the window expires. The signal is not an
		// implementation detail of reopening: it is what cancels the pending close.
		'action.ticket.reopen': real(async (node, ctx) => {
			const ticket = await ctx.getTicket();
			if (!ticket) {
				return {
					...skip('unknown_ticket'),
					handle: 'notReopened',
				};
			}
			// The window already ran out: the child close workflow deleted or
			// archived the channel, so there is nothing left to unlock. Restoring a
			// fully closed ticket is a different feature.
			if (!ticket.open) {
				return {
					...skip('already_closed'),
					handle: 'notReopened',
				};
			}
			// Open and not closing, so there is no pending close to cancel.
			if (!ticket.pendingCloseAt) {
				return {
					...skip('not_closing'),
					handle: 'notReopened',
				};
			}

			const outcome = await temporal.signalReopenTicket(ticket.id);
			if (outcome !== 'reopened') {
				return {
				// `no_window` and `temporal_unavailable` are kept apart in the run
				// log for the same reason the button keeps them apart for a member:
				// one is terminal, the other is worth trying again.
					...skip(outcome === 'unavailable' ? 'temporal_unavailable' : 'no_window'),
					handle: 'notReopened',
				};
			}
			return {};
		}),

		'action.ticket.claim': real(async (node, ctx) => {
			const member = await ctx.resolveSubject(node.params.subject);
			const channel = await ctx.getTicketChannel();
			if (!member || !channel) return skip('unavailable');
			await client.tickets.autoClaim(channel, member.id);
			return {};
		}),

		'action.ticket.sendTranscript': real(async (node, ctx) => {
			const ticket = await ctx.getTicket();
			if (!ticket) return skip('unknown_ticket');

			const destination = node.params?.destination ?? 'opener';
			const dm = destination === 'opener' || destination === 'actor';

			// Resolved before the transcript is rendered: there is no point paying
			// for a render nobody can be sent.
			let target = null;
			if (dm) {
				// A guild that turned DMs off means it, the same as `action.message.dm`.
				const settings = await ctx.getSettings();
				if (settings?.disableDMs) return skip('dms_disabled');
				target = await ctx.resolveSubject(destination === 'actor' ? 'actor' : 'ticketCreator');
			} else if (destination === 'channel') {
				target = resolveGuildChannel(ctx.client, ctx.guildId, node.params?.channelId);
			} else {
				target = await ctx.getTicketChannel();
			}
			if (!target?.send) return skip(dm ? 'unknown_member' : 'unknown_channel');
			// The member's own refusal, checked once the target is known and
			// before the render for the same reason.
			if (dm && await ctx.isDmOptedOut(target.id)) return skip('dm_opted_out');

			// Reads the stored copy when there is one and regenerates when there is
			// not. Under `trigger.ticket.closed` the close path has just written
			// it, so the common case is a storage read and no render at all.
			const html = await transcripts.readHtmlTranscript(client, ticket.id);
			if (!html) return skip('no_transcript');

			const file = Buffer.from(html, 'utf8');
			if (file.byteLength > TRANSCRIPT_LIMIT) return skip('too_large');

			await target.send({ files: [new AttachmentBuilder().setFile(file).setName(`ticket-${ticket.number}-transcript.html`)] });
			return {};
		}),

		'action.ticket.setEmoji': real(async (node, ctx) => {
			const clear = node.params.mode === 'clear';
			const result = await setTicketEmoji(client, {
				actorId: ctx.actorId,
				emoji: clear ? null : node.params.emoji,
				scope: clear ? null : node.params.mode,
				ticketId: ctx.ticketId,
			});
			// `rename_deferred` rides back as an ok-with-reason: the override is
			// persisted the moment this returns, and only the channel name lags.
			return result.ok ? { reason: result.reason } : skip(result.reason);
		}),

		'action.ticket.setPriority': real(async (node, ctx) => {
			const result = await setPriority(client, {
				actorId: ctx.actorId,
				priority: node.params.priority,
				ticketId: ctx.ticketId,
			});
			return result.ok ? { reason: result.reason } : skip(result.reason);
		}),

		'action.ticket.setSlowmode': real(async (node, ctx) => {
			// The editor's duration field speaks milliseconds (see `flow.wait`),
			// Discord's `rateLimitPerUser` speaks whole seconds.
			const result = await setSlowmode(client, {
				actorId: ctx.actorId,
				seconds: Math.round(node.params.ms / 1000),
				ticketId: ctx.ticketId,
			});
			return result.ok ? { reason: result.reason } : skip(result.reason);
		}),

		'action.ticket.move': real(async (node, ctx) => {
			const result = await moveTicket(client, {
				actorId: ctx.actorId,
				categoryId: node.params.categoryId,
				ticketId: ctx.ticketId,
			});
			return result.ok ? { reason: result.reason } : skip(result.reason);
		}),

		'action.ticket.rename': real(async (node, ctx) => {
			const result = await renameTicket(client, {
				actorId: ctx.actorId,
				name: await render(node.params.name, ctx),
				ticketId: ctx.ticketId,
			});
			return result.ok ? { reason: result.reason } : skip(result.reason);
		}),

		'action.ticket.addMember': real(async (node, ctx) => {
			const member = await ctx.resolveSubject(node.params.subject);
			if (!member) return skip('unknown_member');
			const result = await addTicketMember(client, {
				actorId: ctx.actorId,
				ticketId: ctx.ticketId,
				userId: member.id,
			});
			return result.ok ? { reason: result.reason } : skip(result.reason);
		}),

		'action.ticket.removeMember': real(async (node, ctx) => {
			const member = await ctx.resolveSubject(node.params.subject);
			if (!member) return skip('unknown_member');
			const result = await removeTicketMember(client, {
				actorId: ctx.actorId,
				ticketId: ctx.ticketId,
				userId: member.id,
			});
			return result.ok ? { reason: result.reason } : skip(result.reason);
		}),

		'action.ticket.setTopic': real(async (node, ctx) => {
			if (!ctx.ticketId) return skip('unknown_ticket');
			const topic = await render(node.params.topic, ctx);
			await client.prisma.ticket.update({
				// Topics are encrypted at rest, like every other piece of member
				// -supplied text in this schema.
				data: { topic: await pools.crypto.queue(w => w.encrypt(topic)) },
				where: { id: ctx.ticketId },
			});
			return {};
		}),

		/* ── misc ────────────────────────────────────────────────────────────── */

		'action.log': real(async (node, ctx) => {
			logAutomationEvent(client, {
				content: await render(node.params.content, ctx),
				guildId: ctx.guildId,
				userId: ctx.actorId,
			});
			return {};
		}),

		'action.automation.run': real(async (node, ctx) => {
			// Cycles inside one graph are impossible by validation, but A calling B
			// calling A is not detectable at save time — only here.
			if (ctx.atMaxDepth) return skip('max_depth');
			await runNested(node.params.automationKey, ctx);
			return {};
		}),
	};
}

module.exports = {
	makeRunners,
	render,
};

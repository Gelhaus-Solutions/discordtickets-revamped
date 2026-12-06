/**
 * The blocklist: members and roles that may not open tickets.
 *
 * This used to be a JSON array of IDs on the guild, which said who was blocked
 * and nothing else. An entry now carries why, who added it, when, and an
 * optional expiry, and removing one keeps the row (`removedAt`,
 * `removedById`), so the table is the audit trail as well as the list.
 *
 * An entry is *active* when it has not been removed and has not expired. Expiry
 * is checked when asked, not swept: there is no job to fall behind, and an
 * entry that has lapsed simply stops matching.
 *
 * `targetType` is informational. The check matches a member's ID and each of
 * their role IDs against `targetId`, which is all a snowflake needs, and it is
 * why the rows migrated from the old array (which never said which was which)
 * work without a type.
 */

const ms = require('ms');

const MAX_REASON = 500;
const MAX_DURATION = ms('5y');

class BlocklistError extends Error {
	/** @param {'invalid'|'not_found'|'conflict'} code */
	constructor(message, code = 'invalid') {
		super(message);
		this.name = 'BlocklistError';
		this.code = code;
	}
}

const isSnowflake = v => typeof v === 'string' && /^\d{17,19}$/.test(v);

const defaultCodec = () => require('./crypto');
const codec = ctx => ({
	decrypt: ctx.decrypt ?? defaultCodec().decrypt,
	encrypt: ctx.encrypt ?? defaultCodec().encrypt,
});

/** Prisma `where` for "not removed and not expired". */
const activeWhere = (now = new Date()) => ({
	AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }],
	removedAt: null,
});

/** @returns {boolean} */
const isActive = (entry, now = new Date()) =>
	!entry.removedAt && (!entry.expiresAt || entry.expiresAt.getTime() > now.getTime());

/**
 * "7d", "12h", "30 minutes" to a date. Returns null for no expiry.
 * @param {string|null|undefined} input
 * @param {Date} [now]
 * @returns {Date|null}
 * @throws {BlocklistError}
 */
function parseExpiry(input, now = new Date()) {
	if (input === null || input === undefined || String(input).trim() === '') return null;
	const duration = typeof input === 'string' ? ms(input.trim()) : NaN;
	if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) {
		throw new BlocklistError('The duration must be something like 12h, 7d or 2w.');
	}
	if (duration > MAX_DURATION) throw new BlocklistError('The duration is too long. Leave it out for no expiry.');
	return new Date(now.getTime() + duration);
}

function validateReason(reason) {
	if (reason === null || reason === undefined || String(reason).trim() === '') return null;
	if (typeof reason !== 'string') throw new BlocklistError('The reason must be text.');
	const text = reason.trim();
	if (text.length > MAX_REASON) throw new BlocklistError(`The reason can be at most ${MAX_REASON} characters.`);
	return text;
}

/** The row as callers see it, with the reason decrypted. */
const present = (row, decrypt, now) => ({
	active: isActive(row, now),
	addedById: row.addedById,
	createdAt: row.createdAt,
	expiresAt: row.expiresAt,
	guildId: row.guildId,
	id: row.id,
	reason: row.reason ? decrypt(row.reason) : null,
	removedAt: row.removedAt,
	removedById: row.removedById,
	targetId: row.targetId,
	targetType: row.targetType,
});

/**
 * The active entry that blocks this member, if any. One indexed query: it is
 * on the path of every ticket a member tries to open.
 *
 * @param {{ prisma: object }} ctx
 * @param {{ guildId: string, userId: string, roleIds: Iterable<string> }} who
 * @param {Date} [now]
 * @returns {Promise<object|null>} the raw row; `reason` is still encrypted
 */
async function findBlock(ctx, {
	guildId, userId, roleIds,
}, now = new Date()) {
	const targets = [...new Set([userId, ...roleIds])];
	return await ctx.prisma.blocklistEntry.findFirst({
		orderBy: { createdAt: 'desc' },
		where: {
			...activeWhere(now),
			guildId,
			targetId: { in: targets },
		},
	});
}

/**
 * @param {{ prisma: object, encrypt?: Function, decrypt?: Function }} ctx
 * @param {{ guildId: string, targetId: string, targetType?: 'USER'|'ROLE'|null, reason?: string|null, addedById: string, duration?: string|null, expiresAt?: Date|null }} input
 */
async function addEntry(ctx, {
	guildId, targetId, targetType = null, reason = null, addedById, duration = null, expiresAt = null,
}, now = new Date()) {
	if (!isSnowflake(targetId)) throw new BlocklistError('That is not a valid member or role ID.');
	if (targetType !== null && targetType !== 'USER' && targetType !== 'ROLE') {
		throw new BlocklistError('targetType must be USER or ROLE.');
	}
	const text = validateReason(reason);
	const until = expiresAt ?? parseExpiry(duration, now);
	if (until && until.getTime() <= now.getTime()) throw new BlocklistError('The expiry must be in the future.');

	const existing = await ctx.prisma.blocklistEntry.findFirst({
		where: {
			...activeWhere(now),
			guildId,
			targetId,
		},
	});
	if (existing) throw new BlocklistError('That member or role is already blocked.', 'conflict');

	const {
		decrypt, encrypt,
	} = codec(ctx);
	const row = await ctx.prisma.blocklistEntry.create({
		data: {
			addedById,
			expiresAt: until,
			guildId,
			reason: text ? encrypt(text) : null,
			targetId,
			targetType,
		},
	});
	return present(row, decrypt, now);
}

/**
 * Lift the block on a target: every active entry for it is marked removed.
 * @returns {Promise<object[]>} the entries that were lifted
 * @throws {BlocklistError} not_found when nothing was blocked
 */
async function removeTarget(ctx, {
	guildId, targetId, removedById,
}, now = new Date()) {
	const active = await ctx.prisma.blocklistEntry.findMany({
		where: {
			...activeWhere(now),
			guildId,
			targetId,
		},
	});
	if (active.length === 0) throw new BlocklistError('That member or role is not blocked.', 'not_found');
	await ctx.prisma.blocklistEntry.updateMany({
		data: {
			removedAt: now,
			removedById,
		},
		where: { id: { in: active.map(e => e.id) } },
	});
	const { decrypt } = codec(ctx);
	return active.map(e => present({
		...e,
		removedAt: now,
		removedById,
	}, decrypt, now));
}

/** Lift one entry by its id, which is what the audit trail shows. */
async function removeEntry(ctx, {
	guildId, id, removedById,
}, now = new Date()) {
	const entryId = Number(id);
	const row = Number.isInteger(entryId) && entryId > 0
		? await ctx.prisma.blocklistEntry.findUnique({ where: { id: entryId } })
		: null;
	if (!row || row.guildId !== guildId) throw new BlocklistError('That entry does not exist.', 'not_found');
	if (row.removedAt) throw new BlocklistError('That entry has already been removed.', 'conflict');
	const updated = await ctx.prisma.blocklistEntry.update({
		data: {
			removedAt: now,
			removedById,
		},
		where: { id: row.id },
	});
	return present(updated, codec(ctx).decrypt, now);
}

/**
 * Entries, newest first. Active ones by default; `history` adds removed and
 * expired ones, which is the audit trail.
 */
async function listEntries(ctx, {
	guildId, history = false, targetId = null,
}, now = new Date()) {
	const rows = await ctx.prisma.blocklistEntry.findMany({
		orderBy: { createdAt: 'desc' },
		where: {
			...(history ? {} : activeWhere(now)),
			guildId,
			...(targetId ? { targetId } : {}),
		},
	});
	const { decrypt } = codec(ctx);
	return rows.map(row => present(row, decrypt, now));
}

/**
 * The IDs the settings page has always shown: every active target that is not
 * known to be a member. Kept so the settings screen keeps working until the
 * blocklist has a page of its own.
 */
async function activeRoleIds(ctx, guildId, now = new Date()) {
	const rows = await ctx.prisma.blocklistEntry.findMany({
		select: {
			targetId: true,
			targetType: true,
		},
		where: {
			...activeWhere(now),
			guildId,
		},
	});
	return rows.filter(r => r.targetType !== 'USER').map(r => r.targetId);
}

/**
 * Make the active role entries equal `ids`, the way the old array was
 * replaced: IDs not yet blocked are added (no reason), IDs missing from the
 * list are removed. Member entries are never touched.
 */
async function syncRoleIds(ctx, {
	guildId, ids, actorId,
}, now = new Date()) {
	if (!Array.isArray(ids) || !ids.every(isSnowflake)) {
		throw new BlocklistError('blocklist must be an array of role/user IDs.');
	}
	const wanted = new Set(ids);
	const active = await ctx.prisma.blocklistEntry.findMany({
		where: {
			...activeWhere(now),
			guildId,
		},
	});
	const current = new Set(active.map(e => e.targetId));
	for (const id of wanted) {
		if (!current.has(id)) {
			await addEntry(ctx, {
				addedById: actorId,
				guildId,
				targetId: id,
				targetType: 'ROLE',
			}, now);
		}
	}
	for (const entry of active) {
		if (entry.targetType !== 'USER' && !wanted.has(entry.targetId)) {
			await removeTarget(ctx, {
				guildId,
				removedById: actorId,
				targetId: entry.targetId,
			}, now);
		}
	}
}

module.exports = {
	BlocklistError,
	MAX_REASON,
	activeRoleIds,
	activeWhere,
	addEntry,
	findBlock,
	isActive,
	listEntries,
	parseExpiry,
	removeEntry,
	removeTarget,
	syncRoleIds,
	validateReason,
};

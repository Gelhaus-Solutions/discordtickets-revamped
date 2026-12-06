/**
 * Named support teams.
 *
 * Staff used to be attached to categories only through role arrays, so "the
 * billing team" existed nowhere: not in routing, not in who may claim, not in
 * the statistics. A team is a named set of roles that categories reference.
 *
 * A category with a team counts the team's roles as staff *in addition to* its
 * own `staffRoles` (inherited from the server default, as ever). It is purely
 * additive on purpose: a category with no team behaves exactly as before, and
 * giving one a team never removes anybody's access. Everything that already
 * reads `category.staffRoles` from `resolveCategory` gets the team's roles for
 * free; see `withTeamRoles`.
 */

const MAX_NAME = 100;
const MAX_DESCRIPTION = 300;
const MAX_ROLES = 25;

class TeamError extends Error {
	/** @param {'invalid'|'not_found'|'conflict'} code */
	constructor(message, code = 'invalid') {
		super(message);
		this.name = 'TeamError';
		this.code = code;
	}
}

const isSnowflake = v => typeof v === 'string' && /^\d{17,19}$/.test(v);

/**
 * Whitelist a request body into the columns a team has. Nothing the client
 * sends reaches Prisma as is: `guildId` in particular is a writable scalar.
 *
 * @param {object} body
 * @param {{ partial: boolean }} options `partial` for PATCH: absent keys stay absent
 * @returns {{ name?: string, description?: string|null, roleIds?: string[] }}
 * @throws {TeamError}
 */
function validateTeamBody(body, { partial = false } = {}) {
	if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TeamError('The request body must be an object.');
	const data = {};

	if ('name' in body || !partial) {
		const name = typeof body.name === 'string' ? body.name.trim() : '';
		if (name.length === 0 || name.length > MAX_NAME) {
			throw new TeamError(`A team needs a name of 1 to ${MAX_NAME} characters.`);
		}
		data.name = name;
	}

	if ('description' in body) {
		if (body.description === null || body.description === '') {
			data.description = null;
		} else if (typeof body.description === 'string' && body.description.trim().length <= MAX_DESCRIPTION) {
			data.description = body.description.trim();
		} else {
			throw new TeamError(`The description can be at most ${MAX_DESCRIPTION} characters.`);
		}
	}

	if ('roleIds' in body || !partial) {
		const { roleIds } = body;
		if (!Array.isArray(roleIds) || !roleIds.every(isSnowflake)) {
			throw new TeamError('roleIds must be an array of role IDs.');
		}
		const unique = [...new Set(roleIds)];
		if (unique.length === 0) throw new TeamError('A team needs at least one role.');
		if (unique.length > MAX_ROLES) throw new TeamError(`A team can have at most ${MAX_ROLES} roles.`);
		data.roleIds = unique;
	}

	return data;
}

/**
 * The staff roles of a category once its team is counted. Pure, and stable:
 * the category's own roles keep their order and the team's follow, without
 * repeats.
 *
 * @param {string[]} staffRoles the category's resolved `staffRoles`
 * @param {{ roleIds?: unknown }|null|undefined} team
 * @returns {string[]}
 */
function withTeamRoles(staffRoles, team) {
	const own = Array.isArray(staffRoles) ? staffRoles : [];
	const extra = Array.isArray(team?.roleIds) ? team.roleIds : [];
	if (extra.length === 0) return own;
	return [...new Set([...own, ...extra])];
}

const isUniqueViolation = error => error?.code === 'P2002';

async function createTeam(ctx, guildId, body) {
	const data = validateTeamBody(body, { partial: false });
	try {
		return await ctx.prisma.team.create({
			data: {
				...data,
				guildId,
			},
		});
	} catch (error) {
		if (isUniqueViolation(error)) throw new TeamError('A team with that name already exists.', 'conflict');
		throw error;
	}
}

/** @throws {TeamError} not_found, also for a team in another guild */
async function requireTeam(ctx, guildId, id) {
	const teamId = Number(id);
	const team = Number.isInteger(teamId) && teamId > 0
		? await ctx.prisma.team.findUnique({ where: { id: teamId } })
		: null;
	if (!team || team.guildId !== guildId) throw new TeamError('That team does not exist.', 'not_found');
	return team;
}

async function updateTeam(ctx, guildId, id, body) {
	const existing = await requireTeam(ctx, guildId, id);
	const data = validateTeamBody(body, { partial: true });
	try {
		return {
			original: existing,
			updated: await ctx.prisma.team.update({
				data,
				where: { id: existing.id },
			}),
		};
	} catch (error) {
		if (isUniqueViolation(error)) throw new TeamError('A team with that name already exists.', 'conflict');
		throw error;
	}
}

/**
 * Deleting a team detaches its categories (the foreign key is SET NULL) and
 * nothing else. The ids of those categories are returned because their cached
 * rows still carry the team and the caller has to refresh them.
 */
async function deleteTeam(ctx, guildId, id) {
	const existing = await requireTeam(ctx, guildId, id);
	const categories = await ctx.prisma.category.findMany({
		select: { id: true },
		where: { teamId: existing.id },
	});
	await ctx.prisma.team.delete({ where: { id: existing.id } });
	return {
		categoryIds: categories.map(c => c.id),
		team: existing,
	};
}

/**
 * Set or clear a category's team.
 * @param {number|null} teamId null for no team
 * @throws {TeamError}
 */
async function assignTeam(ctx, guildId, categoryId, teamId) {
	const category = await ctx.prisma.category.findUnique({
		select: { guildId: true },
		where: { id: categoryId },
	});
	if (!category || category.guildId !== guildId) throw new TeamError('That category does not exist.', 'not_found');
	if (teamId !== null) await requireTeam(ctx, guildId, teamId);
	return await ctx.prisma.category.update({
		data: { teamId },
		select: {
			id: true,
			teamId: true,
		},
		where: { id: categoryId },
	});
}

/**
 * Per-team ticket statistics, from the same ticket rows the category breakdown
 * is built from. A ticket belongs to the team of its category; tickets in a
 * category with no team are left out rather than pooled under a made-up name.
 *
 * @param {Array<{ categoryId: number|null, open: boolean, createdAt: Date, firstResponseAt?: Date|null, closedAt?: Date|null, feedback?: { rating?: number|null }|null }>} tickets
 * @param {Map<number, number>|Record<number, number>} teamOfCategory category id to team id
 * @param {Array<{ id: number, name: string }>} teams
 */
function teamBreakdown(tickets, teamOfCategory, teams) {
	const lookup = id => (teamOfCategory instanceof Map ? teamOfCategory.get(id) : teamOfCategory[id]);
	const rows = new Map(teams.map(t => [t.id, {
		avgRating: null,
		avgResolutionTime: null,
		avgResponseTime: null,
		closed: 0,
		id: t.id,
		name: t.name,
		open: 0,
		ratings: [],
		resolution: [],
		response: [],
		total: 0,
	}]));
	for (const t of tickets) {
		const row = rows.get(lookup(t.categoryId));
		if (!row) continue;
		row.total++;
		if (t.open) row.open++;
		else row.closed++;
		if (t.firstResponseAt) row.response.push(new Date(t.firstResponseAt) - new Date(t.createdAt));
		if (!t.open && t.closedAt) row.resolution.push(new Date(t.closedAt) - new Date(t.createdAt));
		if (typeof t.feedback?.rating === 'number') row.ratings.push(t.feedback.rating);
	}
	const avg = (list, digits = 0) => {
		if (list.length === 0) return null;
		const mean = list.reduce((a, b) => a + b, 0) / list.length;
		const factor = 10 ** digits;
		return Math.round(mean * factor) / factor;
	};
	return [...rows.values()].map(({
		ratings, resolution, response, ...row
	}) => ({
		...row,
		avgRating: avg(ratings, 2),
		avgResolutionTime: avg(resolution),
		avgResponseTime: avg(response),
	}));
}

module.exports = {
	MAX_DESCRIPTION,
	MAX_NAME,
	MAX_ROLES,
	TeamError,
	assignTeam,
	createTeam,
	deleteTeam,
	requireTeam,
	teamBreakdown,
	updateTeam,
	validateTeamBody,
	withTeamRoles,
};

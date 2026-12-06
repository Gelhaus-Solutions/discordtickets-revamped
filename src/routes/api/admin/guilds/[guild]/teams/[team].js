const { logAdminEvent } = require('../../../../../../lib/logging');
const { sendStaffToolsError } = require('../../../../../../lib/staff-tools-http');
const {
	deleteTeam,
	requireTeam,
	updateTeam,
} = require('../../../../../../lib/teams');
const {
	updateCommandPermissions,
	updateStaffRoles,
} = require('../../../../../../lib/users');

/**
 * A team's roles count as staff in every category that has it, so a change to
 * the team has to reach the cached categories (which carry the team) and the
 * guild-wide staff list `isStaff` reads, exactly as editing `staffRoles` does.
 */
async function refresh(client, req, categoryIds) {
	for (const id of categoryIds) await client.tickets.getCategory(id, true);
	const guild = client.guilds.cache.get(req.params.guild);
	if (!guild) return;
	const staffRoles = await updateStaffRoles(guild);
	if (req.user.accessToken) updateCommandPermissions(guild, req.user.accessToken, staffRoles);
}

module.exports.get = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		try {
			return await requireTeam(client, req.params.guild, req.params.team);
		} catch (error) {
			return sendStaffToolsError(res, error);
		}
	},
	onRequest: [fastify.authenticate, fastify.isAdmin],
});

module.exports.patch = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		try {
			const {
				original, updated,
			} = await updateTeam(client, req.params.guild, req.params.team, req.body ?? {});
			const categories = await client.prisma.category.findMany({
				select: { id: true },
				where: { teamId: updated.id },
			});
			await refresh(client, req, categories.map(c => c.id));
			logAdminEvent(client, {
				action: 'update',
				diff: {
					original,
					updated,
				},
				guildId: req.params.guild,
				target: {
					id: updated.id,
					name: updated.name,
					type: 'team',
				},
				userId: req.user.id,
			});
			return updated;
		} catch (error) {
			return sendStaffToolsError(res, error);
		}
	},
	onRequest: [fastify.authenticate, fastify.isAdmin],
});

module.exports.delete = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		try {
			const {
				categoryIds, team,
			} = await deleteTeam(client, req.params.guild, req.params.team);
			await refresh(client, req, categoryIds);
			logAdminEvent(client, {
				action: 'delete',
				guildId: req.params.guild,
				target: {
					id: team.id,
					name: team.name,
					type: 'team',
				},
				userId: req.user.id,
			});
			return team;
		} catch (error) {
			return sendStaffToolsError(res, error);
		}
	},
	onRequest: [fastify.authenticate, fastify.isAdmin],
});

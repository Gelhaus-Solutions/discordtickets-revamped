const { logAdminEvent } = require('../../../../../../../lib/logging');
const { sendStaffToolsError } = require('../../../../../../../lib/staff-tools-http');
const { assignTeam } = require('../../../../../../../lib/teams');
const {
	updateCommandPermissions,
	updateStaffRoles,
} = require('../../../../../../../lib/users');

/**
 * PUT /api/admin/guilds/:guild/categories/:category/team  { teamId: number|null }
 *
 * Its own endpoint rather than a field on the category PATCH: that body is the
 * category settings form, which round-trips whatever the page loaded, and a
 * team is chosen from the team list, not typed.
 */
module.exports.put = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		const categoryId = Number(req.params.category);
		const teamId = req.body?.teamId ?? null;
		try {
			if (!Number.isInteger(categoryId) || categoryId <= 0) {
				return res.code(400).send({
					error: 'Bad Request',
					message: 'Invalid category.',
					statusCode: 400,
				});
			}
			if (teamId !== null && !Number.isInteger(teamId)) {
				return res.code(400).send({
					error: 'Bad Request',
					message: 'teamId must be a team ID or null.',
					statusCode: 400,
				});
			}
			const category = await assignTeam(client, req.params.guild, categoryId, teamId);
			await client.tickets.getCategory(categoryId, true);
			const guild = client.guilds.cache.get(req.params.guild);
			if (guild) {
				const staffRoles = await updateStaffRoles(guild);
				if (req.user.accessToken) updateCommandPermissions(guild, req.user.accessToken, staffRoles);
			}
			logAdminEvent(client, {
				action: 'update',
				guildId: req.params.guild,
				target: {
					id: categoryId,
					type: 'category',
				},
				userId: req.user.id,
			});
			return category;
		} catch (error) {
			return sendStaffToolsError(res, error);
		}
	},
	onRequest: [fastify.authenticate, fastify.isAdmin],
});

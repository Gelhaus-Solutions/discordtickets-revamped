const { logAdminEvent } = require('../../../../../../lib/logging');
const { sendStaffToolsError } = require('../../../../../../lib/staff-tools-http');
const { createTeam } = require('../../../../../../lib/teams');

module.exports.get = fastify => ({
	handler: async req => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		const teams = await client.prisma.team.findMany({
			include: { categories: { select: { id: true } } },
			orderBy: { name: 'asc' },
			where: { guildId: req.params.guild },
		});
		return teams.map(({
			categories, ...team
		}) => ({
			...team,
			categoryIds: categories.map(c => c.id),
		}));
	},
	onRequest: [fastify.authenticate, fastify.isAdmin],
});

module.exports.post = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		try {
			const team = await createTeam(client, req.params.guild, req.body ?? {});
			logAdminEvent(client, {
				action: 'create',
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

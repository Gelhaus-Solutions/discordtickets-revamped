const { logAdminEvent } = require('../../../../../../lib/logging');
const { sendStaffToolsError } = require('../../../../../../lib/staff-tools-http');
const {
	addEntry,
	listEntries,
} = require('../../../../../../lib/blocklist');

/**
 * GET /api/admin/guilds/:guild/blocklist[?history=true&targetId=…]
 *
 * Active entries, or with `history` every entry ever made: the audit trail.
 */
module.exports.get = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		try {
			return await listEntries(client, {
				guildId: req.params.guild,
				history: req.query.history === 'true',
				targetId: typeof req.query.targetId === 'string' ? req.query.targetId : null,
			});
		} catch (error) {
			return sendStaffToolsError(res, error);
		}
	},
	onRequest: [fastify.authenticate, fastify.isAdmin],
});

module.exports.post = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		const body = req.body ?? {};
		try {
			// Whitelisted by hand: `addedById` and `guildId` are never the
			// client's to say.
			const entry = await addEntry(client, {
				addedById: req.user.id,
				duration: body.duration ?? null,
				guildId: req.params.guild,
				reason: body.reason ?? null,
				targetId: body.targetId,
				targetType: body.targetType ?? null,
			});
			logAdminEvent(client, {
				action: 'create',
				guildId: req.params.guild,
				target: {
					id: entry.targetId,
					type: 'blocklist',
				},
				userId: req.user.id,
			});
			return entry;
		} catch (error) {
			return sendStaffToolsError(res, error);
		}
	},
	onRequest: [fastify.authenticate, fastify.isAdmin],
});

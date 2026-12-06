const { logAdminEvent } = require('../../../../../../lib/logging');
const { sendStaffToolsError } = require('../../../../../../lib/staff-tools-http');
const { removeEntry } = require('../../../../../../lib/blocklist');

/** Lift a block. The entry stays, marked removed, so the history is whole. */
module.exports.delete = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		try {
			const entry = await removeEntry(client, {
				guildId: req.params.guild,
				id: req.params.entry,
				removedById: req.user.id,
			});
			logAdminEvent(client, {
				action: 'delete',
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

const { sendStaffToolsError } = require('../../../../../lib/staff-tools-http');
const {
	deleteNote,
	editNote,
} = require('../../../../../lib/notes');
const { getPrivilegeLevel } = require('../../../../../lib/users');

/** Server managers may change any note; everyone else only their own. */
async function mayManageAll(client, guildId, userId) {
	const guild = client.guilds.cache.get(guildId);
	const member = await guild?.members.fetch(userId).catch(() => null);
	return (await getPrivilegeLevel(member)) >= 2;
}

module.exports.patch = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		try {
			const note = await editNote(client, {
				actorId: req.user.id,
				content: req.body?.content,
				guildId: req.params.guild,
				id: req.params.note,
				isAdmin: await mayManageAll(client, req.params.guild, req.user.id),
			});
			client.log.info.settings(`${req.user.id} edited note ${note.id} in guild ${req.params.guild}`);
			return note;
		} catch (error) {
			return sendStaffToolsError(res, error);
		}
	},
	onRequest: [fastify.authenticate, fastify.isStaff],
});

module.exports.delete = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		try {
			const note = await deleteNote(client, {
				actorId: req.user.id,
				guildId: req.params.guild,
				id: req.params.note,
				isAdmin: await mayManageAll(client, req.params.guild, req.user.id),
			});
			client.log.info.settings(`${req.user.id} deleted note ${note.id} in guild ${req.params.guild}`);
			return note;
		} catch (error) {
			return sendStaffToolsError(res, error);
		}
	},
	onRequest: [fastify.authenticate, fastify.isStaff],
});

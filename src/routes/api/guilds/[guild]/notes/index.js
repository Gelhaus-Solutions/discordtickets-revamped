const { sendStaffToolsError } = require('../../../../../lib/staff-tools-http');
const {
	addNote,
	listTicketNotes,
	listUserNotes,
	validateScope,
} = require('../../../../../lib/notes');

/**
 * GET /api/guilds/:guild/notes?userId=… or ?ticketId=…
 *
 * By member: the notes on that member. By ticket: the notes on the ticket and,
 * beside them, the notes on whoever opened it, which is what staff want in front
 * of them when a ticket is open.
 */
module.exports.get = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		const guildId = req.params.guild;
		const {
			userId, ticketId,
		} = req.query;
		try {
			validateScope({
				ticketId: ticketId ?? null,
				userId: userId ?? null,
			});
			if (ticketId) {
				const notes = await listTicketNotes(client, {
					guildId,
					ticketId,
				});
				if (!notes) {
					return res.code(404).send({
						error: 'Not Found',
						message: 'That ticket does not exist.',
						statusCode: 404,
					});
				}
				return notes;
			}
			return {
				user: await listUserNotes(client, {
					guildId,
					userId,
				}),
				userId,
			};
		} catch (error) {
			return sendStaffToolsError(res, error);
		}
	},
	onRequest: [fastify.authenticate, fastify.isStaff],
});

module.exports.post = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		const body = req.body ?? {};
		try {
			const note = await addNote(client, {
				authorId: req.user.id,
				content: body.content,
				guildId: req.params.guild,
				ticketId: body.ticketId ?? null,
				userId: body.userId ?? null,
			});
			client.log.info.settings(`${req.user.id} added note ${note.id} in guild ${req.params.guild}`);
			return note;
		} catch (error) {
			return sendStaffToolsError(res, error);
		}
	},
	onRequest: [fastify.authenticate, fastify.isStaff],
});

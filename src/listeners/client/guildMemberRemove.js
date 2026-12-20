const { Listener } = require('@eartharoid/dbf');
const temporal = require('../../lib/temporal');
const { emit } = require('../../lib/automations/dispatcher');

module.exports = class extends Listener {
	constructor(client, options) {
		super(client, {
			...options,
			emitter: client,
			event: 'guildMemberRemove',
		});
	}

	/**
	 *
	 * @param {import("discord.js").GuildMember} member
	 */
	async run(member) {
		/** @type {import("client")} */
		const client = this.client;

		// Durable parent workflow fans out to a child close per open ticket.
		await temporal.startCascadeCloseUser({
			guildId: member.guild.id,
			reason: 'user left server',
			userId: member.id,
		}).catch(async err => {
			// Closing is not allowed to depend on Temporal being reachable (see
			// `acceptClose`), or tickets of members who left stay open for staff to
			// find by hand. `finallyClose` claims each close, so a retry is harmless.
			client.log.warn('Temporal is unavailable, closing the tickets of %s in-process: %s', member.id, err?.message ?? err);
			try {
				const tickets = await client.prisma.ticket.findMany({
					select: { id: true },
					where: {
						createdById: member.id,
						guildId: member.guild.id,
						open: true,
					},
				});
				for (const { id } of tickets) {
					await client.tickets.finallyClose(id, { reason: 'user left server' })
						.catch(error => client.log.error('In-process close of ticket %s failed: %s', id, error?.message ?? error));
				}
			} catch (error) {
				client.log.error(error);
			}
		});

		// No `member` capability: they are already gone, so an automation can act
		// on their id but cannot fetch them.
		emit(client, 'trigger.member.left', {
			guildId: member.guild.id,
			userId: member.id,
			vars: { name: member.user?.username },
		});
	}
};

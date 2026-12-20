const temporal = require('./temporal');
const { resolveCategory } = require('./settings/inheritance');

/**
 * @param {import("client")} client
 */
module.exports = async client => {
	// load ticket numbers
	const guilds = await client.prisma.guild.findMany({ select: { id: true } });
	for (const guild of guilds) {
		const { _max: { number: max } } = await client.prisma.ticket.aggregate({
			_max: { number: true },
			where: { guildId: guild.id },
		});
		client.tickets.$numbers[guild.id] = max ?? 0;
	}

	// load total number of open tickets
	//
	// `guild` is selected alongside `cooldown` because a NULL cooldown means
	// "use the server-wide default" — restoring the member cooldowns below from
	// the raw column would silently skip every category that inherits one.
	const categories = (await client.prisma.category.findMany({
		select: {
			cooldown: true,
			guild: { select: { cooldown: true } },
			id: true,
			tickets: {
				select: {
					createdById: true,
					guildId: true,
					id: true,
					pendingCloseAt: true,
				},
				where: { open: true },
			},
		},
	})).map(category => resolveCategory(category));
	let deleted = 0;
	let ticketCount = 0;
	let cooldowns = 0;
	for (const category of categories) {
		ticketCount += category.tickets.length;
		client.tickets.$count.categories[category.id] = { total: category.tickets.length };
		for (const ticket of category.tickets) {
			if (client.tickets.$count.categories[category.id][ticket.createdById]) {
				client.tickets.$count.categories[category.id][ticket.createdById]++;
			} else {
				client.tickets.$count.categories[category.id][ticket.createdById] = 1;
			}
			/** @type {import("discord.js").Guild} */
			const guild = client.guilds.cache.get(ticket.guildId);
			// An archived thread is never in the cache, so a missing entry proves
			// nothing: ask Discord, and treat only Unknown Channel as deleted. Any
			// other failure (rate limit, outage, missing access) leaves the ticket
			// alone until the next start.
			let gone = false;
			if (guild && guild.available && !client.channels.cache.has(ticket.id)) {
				try {
					await client.channels.fetch(ticket.id);
				} catch (error) {
					if (error?.code === 10003) {
						gone = true;
					} else {
						client.log.warn('Could not check whether the channel of ticket %s exists: %s', ticket.id, error?.message ?? error);
					}
				}
			}
			if (gone) {
				deleted += 0;
				try {
					await client.tickets.finallyClose(ticket.id, { reason: 'channel deleted' });
				} catch (error) {
					client.log.warn('Failed to close ticket', ticket.id);
					client.log.error(error);
				}
			} else if (process.env.PUBLIC_BOT !== 'true' && !ticket.pendingCloseAt) {
				// Re-establish the durable inactivity workflow for this open ticket
				// (idempotent; lastActivityAt: 0 lets the workflow read the DB value).
				// Tickets in a reopen grace window are skipped — the durable
				// reopenWindowWorkflow owns them until it reopens or closes.
				temporal.ensureStaleWorkflow({
					guildId: ticket.guildId,
					lastActivityAt: 0,
					ticketId: ticket.id,
				}).catch(error => client.log.error(error));
			}

		}
		if (category.cooldown) {
			const recent = await client.prisma.ticket.findMany({
				orderBy: { createdAt: 'asc' },
				select: {
					createdAt: true,
					createdById: true,
				},
				where: {
					categoryId: category.id,
					createdAt: { gt: new Date(Date.now() - category.cooldown) },
				},
			});
			cooldowns += recent.length;
			for (const ticket of recent) {
				const cacheKey = `cooldowns/category-member:${category.id}-${ticket.createdById}`;
				const expiresAt = ticket.createdAt.getTime() + category.cooldown;
				const TTL = expiresAt - Date.now();
				await client.keyv.set(cacheKey, expiresAt, TTL);
			}
		}
	}
	// const ticketCount = categories.reduce((total, category) => total + category.tickets.length, 0);
	client.log.info(`Cached ticket count of ${categories.length} categories (${ticketCount} open tickets)`);
	client.log.info(`Loaded ${cooldowns} active cooldowns`);
	client.log.info(`Closed ${deleted} deleted tickets`);
	return true;
};

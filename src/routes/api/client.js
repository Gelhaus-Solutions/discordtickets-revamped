/* eslint-disable no-underscore-dangle */

const ms = require('ms');
const pkg = require('../../../package.json');
const {
	getAverageTimes, getAverageRating,
} = require('../../lib/stats');
const { gatherGuilds } = require('../../lib/shards-http');

module.exports.get = () => ({
	handler: async req => {
		/** @type {import("client")} */
		const client = req.routeOptions.config.client;
		const cacheKey = 'cache/stats/client';
		let cached = await client.keyv.get(cacheKey);
		if (!cached) {
			// Every shard's guilds, not just this process's.
			const everywhere = await gatherGuilds(client);
			const [
				categories,
				members,
				tags,
				tickets,
				closedTickets,
				users,
			] = await Promise.all([
				client.prisma.category.count(),
				everywhere.members,
				client.prisma.tag.count(),
				client.prisma.ticket.count(),
				client.prisma.ticket.findMany({
					select: {
						closedAt: true,
						createdAt: true,
						feedback: { select: { rating: true } },
						firstResponseAt: true,
					},
					where: {
						firstResponseAt: { not: null },
						open: false,
					},
				}),
				client.prisma.user.aggregate({
					_count: true,
					_sum: { messageCount: true },
				}),
			]);
			const {
				avgResolutionTime,
				avgResponseTime,
			} = await getAverageTimes(closedTickets);
			const avgRating = await getAverageRating(closedTickets);

			cached = {
				avatar: client.user.avatarURL(),
				discriminator: client.user.discriminator,
				id: client.user.id,
				public: (process.env.PUBLIC_BOT === 'true'),
				stats: {
					activatedUsers: users._count,
					archivedMessages: users._sum.messageCount,
					avgRating: avgRating.toFixed(1),
					avgResolutionTime: ms(avgResolutionTime),
					avgResponseTime: ms(avgResponseTime),
					categories,
					guilds: everywhere.guilds,
					members,
					tags,
					tickets,
				},
				username: client.user.username,
				version: pkg.version,
			};
			// A total missing a shard that did not answer is not worth keeping.
			if (!everywhere.partial) await client.keyv.set(cacheKey, cached, ms('15m'));
		}
		return cached;
	},
});

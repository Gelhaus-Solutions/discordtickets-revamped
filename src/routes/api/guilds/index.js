const { gatherGuilds } = require('../../../lib/shards-http');

module.exports.get = fastify => ({
	handler: async (req, res) => {
		const { client } = req.routeOptions.config;
		const guilds = await (await fetch('https://discordapp.com/api/users/@me/guilds', { headers: { 'Authorization': `Bearer ${req.user.accessToken}` } })).json();
		// Across every shard: the member's privilege level is worked out by the
		// process that holds each guild.
		const { found } = await gatherGuilds(client, {
			ids: guilds.map(guild => guild.id),
			userId: req.user.id,
		});
		res.send(found.map(guild => ({
			id: guild.id,
			logo: guild.logo,
			name: guild.name,
			privilegeLevel: guild.privilegeLevel,
		})));
	},
	onRequest: [fastify.authenticate],
});

const { PermissionsBitField } = require('discord.js');
const { iconURL } = require('../../../../lib/misc');
const { gatherGuilds } = require('../../../../lib/shards-http');

module.exports.get = fastify => ({
	handler: async (req, res) => {
		const { client } = req.routeOptions.config;
		const guilds = await (await fetch('https://discordapp.com/api/users/@me/guilds', { headers: { 'Authorization': `Bearer ${req.user.accessToken}` } })).json();
		const manageable = guilds
			.filter(guild => guild.owner || new PermissionsBitField(guild.permissions.toString()).has(PermissionsBitField.Flags.ManageGuild));
		// Which of them the bot is in, on any shard.
		const { found } = await gatherGuilds(client, { ids: manageable.map(guild => guild.id) });
		const added = new Map(found.map(guild => [guild.id, guild]));
		res.send(
			manageable.map(guild => ({
				added: added.has(guild.id),
				id: guild.id,
				logo: added.get(guild.id)?.logo ?? iconURL({
					client,
					icon: guild.icon,
					id: guild.id,
				}),
				name: guild.name,
			})),
		);
	},
	onRequest: [fastify.authenticate],
});

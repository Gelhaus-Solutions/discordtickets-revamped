const {
	getPermissions,
	getPrivilegeLevel,
} = require('../../../../lib/users');
const { iconURL } = require('../../../../lib/misc');

module.exports.get = fastify => ({
	handler: async (req, res) => {
		const { client } = req.routeOptions.config;
		const guild = client.guilds.cache.get(req.params.guild);
		const member = await guild.members.fetch(req.user.id);
		res.send({
			id: guild.id,
			logo: iconURL(guild),
			name: guild.name,
			// What the member may open: `privilegeLevel` is the Discord-derived
			// rank, `permissions` adds what their roles were granted.
			permissions: [...await getPermissions(member)].sort(),
			privilegeLevel: await getPrivilegeLevel(member),
		});
	},
	onRequest: [fastify.authenticate, fastify.isMember],
});


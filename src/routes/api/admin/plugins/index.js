/**
 * The plugins this process loaded, and why any did not.
 *
 * Operators only (the ids in `SUPER`): a plugin is installed on the bot, not in
 * a server, so a server admin has nothing to do with the list. Names, versions,
 * permissions and the reason a plugin was refused; never a plugin's config.
 */
module.exports.get = fastify => ({
	handler: async (req, res) => {
		const { client } = req.routeOptions.config;
		if (!client.supers.includes(req.user.id)) {
			return res.code(403).send({
				error: 'Forbidden',
				message: 'Only the operators listed in the SUPER environment variable can see the installed plugins.',
				statusCode: 403,
			});
		}
		return client.plugins.list();
	},
	onRequest: [fastify.authenticate],
});

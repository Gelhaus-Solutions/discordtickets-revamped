const {
	isPeerRequest, summariseLocal,
} = require('../../../lib/shards-http');

/**
 * What this process knows of the guilds it holds, for the other shard
 * processes. Answers only to a peer holding the shared key.
 */
module.exports.post = () => ({
	handler: async req => {
		const { client } = req.routeOptions.config;
		const {
			ids, userId,
		} = req.body ?? {};
		return summariseLocal(client, {
			ids: Array.isArray(ids) ? ids.map(String) : undefined,
			userId: typeof userId === 'string' ? userId : undefined,
		});
	},
	onRequest: [async (req, res) => {
		// Indistinguishable from a path that does not exist.
		if (!isPeerRequest(req)) {
			return res.code(404).send({
				error: 'Not Found',
				message: 'The requested resource could not be found.',
				statusCode: 404,
			});
		}
	}],
});

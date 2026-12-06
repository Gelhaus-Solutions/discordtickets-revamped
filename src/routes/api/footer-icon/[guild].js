/**
 * The image a server uploaded for its embed footers.
 *
 * Unauthenticated, because Discord's media proxy fetches it from the outside
 * when an embed is rendered. It serves one small image per guild id and nothing
 * else: no setting, no name, no sign of whether the guild exists beyond a 404.
 *
 * The bytes were checked against their magic numbers when they were stored, and
 * `nosniff` (from helmet) keeps a browser from deciding otherwise. SVG is not an
 * accepted type for that reason.
 */
module.exports.get = () => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		const { guild } = req.params;

		if (!/^\d{17,20}$/.test(guild)) return res.code(404).send();

		const icon = await client.prisma.guildFooterIcon.findUnique({
			select: {
				contentType: true,
				data: true,
			},
			where: { guildId: guild },
		});
		if (!icon) return res.code(404).send();

		// The `v` in the URL changes with every upload, so a copy is never stale.
		res.header('Cache-Control', 'public, max-age=31536000, immutable');
		res.header('Content-Type', icon.contentType);
		return res.send(Buffer.from(icon.data));
	},
});

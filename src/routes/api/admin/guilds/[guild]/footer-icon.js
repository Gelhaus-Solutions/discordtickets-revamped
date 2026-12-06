const { logAdminEvent } = require('../../../../../lib/logging.js');
const { validateFooterIcon } = require('../../../../../lib/footer-icon');

/** What the dashboard needs to show the current image, and nothing of its bytes. */
const state = async (client, id) => {
	const guild = await client.prisma.guild.findUnique({
		select: {
			footerIcon: true,
			footerIconVersion: true,
		},
		where: { id },
	});
	return {
		footerIcon: guild?.footerIcon ?? 'guild',
		footerIconVersion: guild?.footerIconVersion ?? 0,
	};
};

/** The category cache embeds the guild's settings, so it has to learn about the new version. */
const refreshCategories = async (client, id) => {
	const categories = await client.prisma.category.findMany({
		select: { id: true },
		where: { guildId: id },
	});
	for (const { id: categoryId } of categories) await client.tickets.getCategory(categoryId, true);
};

module.exports.get = fastify => ({
	handler: async req => state(req.routeOptions.config.client, req.params.guild),
	onRequest: [fastify.authenticate, fastify.isAdmin],
});

// Replaces the image. The body is `{ image: "data:image/png;base64,..." }`; a URL
// is not accepted, for the reason the bot avatar does not take one either.
module.exports.put = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		const id = req.params.guild;

		let image;
		try {
			image = validateFooterIcon(req.body?.image);
		} catch (error) {
			return res.code(400).send({
				error: 'Bad Request',
				message: error.message,
				statusCode: 400,
			});
		}

		const original = await state(client, id);
		await client.prisma.guild.upsert({
			create: { id },
			update: {},
			where: { id },
		});
		await client.prisma.guildFooterIcon.upsert({
			create: {
				contentType: image.contentType,
				data: image.data,
				guildId: id,
			},
			update: {
				contentType: image.contentType,
				data: image.data,
			},
			where: { guildId: id },
		});
		await client.prisma.guild.update({
			data: { footerIconVersion: { increment: 1 } },
			where: { id },
		});
		await refreshCategories(client, id);

		const updated = await state(client, id);
		logAdminEvent(client, {
			action: 'update',
			diff: {
				original,
				updated,
			},
			guildId: id,
			target: {
				id,
				name: client.guilds.cache.get(id)?.name ?? id,
				type: 'footer icon',
			},
			userId: req.user.id,
		});
		return updated;
	},
	onRequest: [fastify.authenticate, fastify.isAdmin],
});

module.exports.delete = fastify => ({
	handler: async req => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		const id = req.params.guild;

		const original = await state(client, id);
		await client.prisma.guildFooterIcon.deleteMany({ where: { guildId: id } });
		// Back to the server's icon rather than to a custom choice with no image.
		await client.prisma.guild.updateMany({
			data: {
				footerIcon: original.footerIcon === 'custom' ? 'guild' : original.footerIcon,
				footerIconVersion: 0,
			},
			where: { id },
		});
		await refreshCategories(client, id);

		const updated = await state(client, id);
		logAdminEvent(client, {
			action: 'delete',
			diff: {
				original,
				updated,
			},
			guildId: id,
			target: {
				id,
				name: client.guilds.cache.get(id)?.name ?? id,
				type: 'footer icon',
			},
			userId: req.user.id,
		});
		return updated;
	},
	onRequest: [fastify.authenticate, fastify.isAdmin],
});

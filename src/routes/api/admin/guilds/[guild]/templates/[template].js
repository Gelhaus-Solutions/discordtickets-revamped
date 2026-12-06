const { logAdminEvent } = require('../../../../../../lib/logging');
const {
	describeTemplateError,
	loadRefs,
	validateTemplateBody,
} = require('../../../../../../lib/layout-templates');

const notFound = res => res.code(404).send({
	code: 'not_found',
	errors: [{
		message: 'That template does not exist.',
		type: 'not_found',
	}],
	statusCode: 404,
});

/** The template, only if it belongs to the guild in the route. */
async function findTemplate(client, req) {
	const id = Number(req.params.template);
	if (!Number.isInteger(id) || id <= 0) return null;
	const template = await client.prisma.layoutTemplate.findUnique({ where: { id } });
	return template && template.guildId === req.params.guild ? template : null;
}

module.exports.get = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		return await findTemplate(client, req) ?? notFound(res);
	},
	onRequest: [fastify.authenticate, fastify.isAdmin],
});

module.exports.patch = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		const original = await findTemplate(client, req);
		if (!original) return notFound(res);

		try {
			const data = validateTemplateBody(req.body, {
				partial: true,
				refs: await loadRefs(client, original.guildId),
				scope: original.scope,
			});

			const template = await client.prisma.layoutTemplate.update({
				data,
				where: { id: original.id },
			});

			logAdminEvent(client, {
				action: 'update',
				diff: {
					original,
					updated: template,
				},
				guildId: original.guildId,
				target: {
					id: template.id,
					name: template.name,
					type: 'template',
				},
				userId: req.user.id,
			});

			return template;
		} catch (error) {
			const described = describeTemplateError(error);
			if (described) return res.code(described.status).send(described.body);
			throw error;
		}
	},
	onRequest: [fastify.authenticate, fastify.isAdmin],
});

module.exports.delete = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		const original = await findTemplate(client, req);
		if (!original) return notFound(res);

		const template = await client.prisma.layoutTemplate.delete({ where: { id: original.id } });

		logAdminEvent(client, {
			action: 'delete',
			guildId: original.guildId,
			target: {
				id: template.id,
				name: template.name,
				type: 'template',
			},
			userId: req.user.id,
		});

		return template;
	},
	onRequest: [fastify.authenticate, fastify.isAdmin],
});

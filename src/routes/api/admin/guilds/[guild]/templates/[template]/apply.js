const {
	APPLY_KINDS,
	describeTemplateError,
	instantiate,
	validateContent,
} = require('../../../../../../../lib/layout-templates');

/**
 * What an editor inserts for a template, checked against the context it is
 * being inserted into. Read-only: nothing is stored, and the blocks come back
 * with new ids every time.
 */
module.exports.get = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		const { kind } = req.query ?? {};
		if (!APPLY_KINDS.includes(kind)) {
			return res.code(400).send({
				code: 'invalid_kind',
				errors: [{
					message: `The kind must be one of: ${APPLY_KINDS.join(', ')}.`,
					type: 'invalid_kind',
				}],
				statusCode: 400,
			});
		}

		const id = Number(req.params.template);
		const template = Number.isInteger(id) && id > 0
			? await client.prisma.layoutTemplate.findUnique({ where: { id } })
			: null;
		if (!template || template.guildId !== req.params.guild) {
			return res.code(404).send({
				code: 'not_found',
				errors: [{
					message: 'That template does not exist.',
					type: 'not_found',
				}],
				statusCode: 404,
			});
		}

		try {
			validateContent(template.scope, template.content, { kind });
		} catch (error) {
			const described = describeTemplateError(error);
			if (described) return res.code(described.status).send(described.body);
			throw error;
		}

		return instantiate(template);
	},
	onRequest: [fastify.authenticate, fastify.isAdmin],
});

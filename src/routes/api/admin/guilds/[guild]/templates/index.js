const { logAdminEvent } = require('../../../../../../lib/logging');
const {
	APPLY_KINDS,
	MAX_PER_GUILD,
	describeTemplateError,
	incompatibilities,
	loadRefs,
	validateTemplateBody,
} = require('../../../../../../lib/layout-templates');

module.exports.get = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		const { kind } = req.query ?? {};
		if (kind !== undefined && !APPLY_KINDS.includes(kind)) {
			return res.code(400).send({
				code: 'invalid_kind',
				errors: [{
					message: `The kind must be one of: ${APPLY_KINDS.join(', ')}.`,
					type: 'invalid_kind',
				}],
				statusCode: 400,
			});
		}

		const templates = await client.prisma.layoutTemplate.findMany({
			orderBy: { name: 'asc' },
			where: { guildId: req.params.guild },
		});

		// With a `kind`, say which ones fit there so the picker can grey the rest
		// out instead of letting the admin find out on apply.
		return kind
			? templates.map(template => ({
				...template,
				problems: incompatibilities(template, kind),
			}))
			: templates;
	},
	onRequest: [fastify.authenticate, fastify.isAdmin],
});

module.exports.post = fastify => ({
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		const guildId = req.params.guild;

		try {
			const data = validateTemplateBody(req.body, { refs: await loadRefs(client, guildId) });

			const count = await client.prisma.layoutTemplate.count({ where: { guildId } });
			if (count >= MAX_PER_GUILD) {
				return res.code(400).send({
					code: 'limit_reached',
					errors: [{
						message: `A server can keep at most ${MAX_PER_GUILD} templates.`,
						type: 'limit_reached',
					}],
					statusCode: 400,
				});
			}

			const template = await client.prisma.layoutTemplate.create({
				data: {
					...data,
					createdById: req.user.id,
					guild: { connect: { id: guildId } },
				},
			});

			logAdminEvent(client, {
				action: 'create',
				guildId,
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

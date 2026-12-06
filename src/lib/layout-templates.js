/**
 * Saved Components v2 parts.
 *
 * A template is a piece of a block layout a server wants to reuse: a whole
 * layout, one container or one block. It is stored in the shape the block editor
 * already keeps in `Panel.layout`, so saving one from an editor and applying one
 * to an editor are both a plain copy.
 *
 * Three things need care and live here rather than in the routes:
 *
 *   - What may be stored. A template can come from any of the contexts in
 *     `components-v2.js` and be applied to any other, so it is checked against the
 *     union (`TEMPLATE_KIND`) when saved and against the target context when
 *     applied. A block that only exists in an opening message is a fine template
 *     and a refusal to apply it to a DM, with the editor's own wording.
 *   - Block ids. The editor keys its list by `block.id`; two copies of one
 *     template in one message must not share them, so every apply mints new ones.
 *   - What a client may set. Only name, description and content are writable; the
 *     scope is fixed at creation, and the guild comes from the route.
 */

const { randomUUID } = require('crypto');
const {
	BLOCK_TYPES,
	LAYOUT_VERSION,
	LayoutError,
	TEMPLATE_KIND,
	validateLayout,
} = require('./components-v2');
const { triggerNodes } = require('./automations/validate');

const SCOPES = ['layout', 'container', 'block'];

/** Per server. A template is a few KB; this keeps the list a screen can show. */
const MAX_PER_GUILD = 100;

const NAME_MAX = 100;
const DESCRIPTION_MAX = 200;

class TemplateError extends Error {
	/**
	 * @param {string} code
	 * @param {string} message
	 * @param {number} [statusCode]
	 */
	constructor(code, message, statusCode = 400) {
		super(message);
		this.name = 'TemplateError';
		this.code = code;
		this.statusCode = statusCode;
	}
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Put a template's content into a layout `validateLayout` understands, and say
 * how to turn a path in that layout back into a path in the content.
 *
 * @returns {{layout: object, rewrite: (path: string) => string}}
 */
function wrap(scope, content) {
	if (scope === 'layout') {
		return {
			layout: content,
			rewrite: path => (path ? `content.${path}` : 'content'),
		};
	}
	if (scope === 'container') {
		return {
			layout: {
				blocks: [content],
				version: LAYOUT_VERSION,
			},
			rewrite: path => `content${path.replace(/^blocks\[0\]/, '')}`,
		};
	}
	return {
		layout: {
			blocks: [{
				blocks: [content],
				type: 'container',
			}],
			version: LAYOUT_VERSION,
		},
		rewrite: path => `content${path.replace(/^blocks\[0\]\.blocks\[0\]/, '')}`,
	};
}

/**
 * Check a template's content for its scope.
 *
 * @param {string} scope
 * @param {unknown} content
 * @param {object} [options]
 * @param {string} [options.kind] a context from `BLOCK_TYPES` to check it against
 *   instead of the union, used when applying
 * @param {object} [options.refs] `{categoryIds, automationKeys}` of the guild
 * @throws {LayoutError|TemplateError}
 */
function validateContent(scope, content, {
	kind = TEMPLATE_KIND, refs = {},
} = {}) {
	if (!isObject(content)) {
		throw new TemplateError('invalid_content', 'The template content must be an object.');
	}
	if (scope === 'container' && content.type !== 'container') {
		throw new TemplateError('invalid_content', 'A container template must hold a container.');
	}
	if (scope === 'block' && content.type === 'container') {
		throw new TemplateError('invalid_content', 'A block template cannot hold a container. Save it as a container template.');
	}

	const {
		layout, rewrite,
	} = wrap(scope, content);
	try {
		validateLayout(layout, {
			automationKeys: refs.automationKeys ?? null,
			categoryIds: refs.categoryIds ?? null,
			kind,
			// Only a whole layout is a finished message; a piece is checked for
			// what it is, not for what the message around it still lacks.
			partial: scope !== 'layout',
		});
	} catch (error) {
		if (!(error instanceof LayoutError)) throw error;
		throw new LayoutError(error.errors.map(e => ({
			...e,
			path: rewrite(e.path),
		})));
	}
}

/**
 * The problems that would stop a template being applied to a context, or an
 * empty list when it fits.
 *
 * @param {{scope: string, content: object}} template
 * @param {string} kind a key of `BLOCK_TYPES`
 * @returns {{code: string, message: string, path: string}[]}
 */
function incompatibilities(template, kind) {
	try {
		validateContent(template.scope, template.content, { kind });
		return [];
	} catch (error) {
		if (error instanceof LayoutError) return error.errors;
		if (error instanceof TemplateError) {
			return [{
				code: error.code,
				message: error.message,
				path: 'content',
			}];
		}
		throw error;
	}
}

/**
 * A copy of the blocks with every block id replaced.
 *
 * Walks the block tree rather than the whole JSON: only blocks carry editor ids,
 * and a `categoryId` or a button `id`-like field elsewhere must stay as saved.
 */
function withFreshIds(blocks) {
	return blocks.map(block => {
		const copy = structuredClone(block);
		const walk = node => {
			node.id = randomUUID();
			if (node.type === 'container' && Array.isArray(node.blocks)) node.blocks.forEach(walk);
		};
		walk(copy);
		return copy;
	});
}

/**
 * What an editor inserts when a template is applied: top-level blocks for a
 * layout or a container, one inner block for a block.
 *
 * @param {{scope: string, content: object}} template
 * @returns {{scope: string, blocks: object[]}}
 */
function instantiate(template) {
	const blocks = template.scope === 'layout' ? template.content.blocks : [template.content];
	return {
		blocks: withFreshIds(blocks),
		scope: template.scope,
	};
}

/**
 * Build a safe `data` payload for a template create/update.
 *
 * @param {Record<string, unknown>} body the request body (untrusted)
 * @param {object} [options]
 * @param {boolean} [options.partial] PATCH: an absent field is left alone
 * @param {string} [options.scope] the stored scope, which a PATCH may not change
 * @param {object} [options.refs] `{categoryIds, automationKeys}` of the guild
 * @returns {{name?: string, description?: string|null, scope?: string, content?: object}}
 * @throws {TemplateError|LayoutError}
 */
function validateTemplateBody(body, {
	partial = false, refs = {}, scope = null,
} = {}) {
	if (!isObject(body)) throw new TemplateError('invalid_body', 'The request body must be an object.');
	const data = {};

	if (!partial || body.name !== undefined) {
		const name = typeof body.name === 'string' ? body.name.trim() : '';
		if (!name) throw new TemplateError('name_required', 'A template needs a name.');
		if (name.length > NAME_MAX) throw new TemplateError('name_too_long', `A template name may be at most ${NAME_MAX} characters.`);
		data.name = name;
	}

	if (!partial || body.description !== undefined) {
		if (body.description === null || body.description === undefined || body.description === '') {
			data.description = null;
		} else if (typeof body.description !== 'string') {
			throw new TemplateError('invalid_description', 'The description must be text.');
		} else if (body.description.trim().length > DESCRIPTION_MAX) {
			throw new TemplateError('description_too_long', `A description may be at most ${DESCRIPTION_MAX} characters.`);
		} else {
			data.description = body.description.trim();
		}
	}

	if (!partial) {
		if (!SCOPES.includes(body.scope)) {
			throw new TemplateError('invalid_scope', `The scope must be one of: ${SCOPES.join(', ')}.`);
		}
		data.scope = body.scope;
	} else if (body.scope !== undefined && body.scope !== scope) {
		throw new TemplateError('scope_fixed', 'A template keeps the scope it was saved with. Save a new template instead.');
	}

	if (!partial || body.content !== undefined) {
		validateContent(partial ? scope : data.scope, body.content, { refs });
		data.content = body.content;
	}

	return data;
}

/**
 * Turn an error from the template path into an HTTP response shape, or null for
 * one that is not ours.
 *
 * @returns {{status: number, body: object}|null}
 */
function describeTemplateError(error) {
	if (error instanceof LayoutError) {
		return {
			body: {
				code: 'invalid_layout',
				errors: error.errors.map(e => ({
					message: e.path ? `${e.path}: ${e.message}` : e.message,
					type: e.code,
				})),
				statusCode: 400,
			},
			status: 400,
		};
	}
	if (error instanceof TemplateError) {
		return {
			body: {
				code: error.code,
				errors: [{
					message: error.message,
					type: error.code,
				}],
				statusCode: error.statusCode,
			},
			status: error.statusCode,
		};
	}
	// Unique (guildId, name)
	if (error?.code === 'P2002') {
		return {
			body: {
				code: 'name_taken',
				errors: [{
					message: 'A template with that name already exists.',
					type: 'name_taken',
				}],
				statusCode: 409,
			},
			status: 409,
		};
	}
	return null;
}

/**
 * What a template's buttons may point at: this server's categories and the
 * automations a button press can start. The same lookup `automations/http.js`
 * does, without that module's Temporal client, which a route that never starts
 * a workflow has no business loading.
 *
 * @returns {Promise<{categoryIds: Set<number>, automationKeys: Set<string>}>}
 */
async function loadRefs(client, guildId) {
	const [categories, automations] = await Promise.all([
		client.prisma.category.findMany({
			select: { id: true },
			where: { guildId },
		}),
		client.prisma.automation.findMany({
			select: {
				graph: true,
				key: true,
			},
			where: { guildId },
		}),
	]);
	return {
		automationKeys: new Set(automations
			.filter(a => triggerNodes(a.graph).some(n => n.type === 'trigger.button.pressed'))
			.map(a => a.key)),
		categoryIds: new Set(categories.map(c => c.id)),
	};
}

/** The contexts a template can be applied to, for validating a `kind` query. */
const APPLY_KINDS = Object.keys(BLOCK_TYPES);

module.exports = {
	APPLY_KINDS,
	DESCRIPTION_MAX,
	MAX_PER_GUILD,
	NAME_MAX,
	SCOPES,
	TemplateError,
	describeTemplateError,
	incompatibilities,
	instantiate,
	loadRefs,
	validateContent,
	validateTemplateBody,
	withFreshIds,
};

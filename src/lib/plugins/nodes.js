/**
 * Plugin nodes: the automation catalogue, extended.
 *
 * A plugin node is declared with the same shape as an entry in
 * `automations/registry.js` (category, label, outputs, params, needs, provides,
 * validate), so the validator, the capability walk, the run log and the
 * dashboard catalogue treat it exactly like a built-in one. This file only adds
 * what a built-in does not need: an owner, a namespaced type id, and a `run`
 * (and for triggers a `match`) that is plugin code rather than ours.
 *
 * ## Why an overlay and not an entry in NODE_TYPES
 *
 * `NODE_TYPES` is the set the editor's icon mirror is checked against, and it is
 * the same in every process. Plugin nodes come and go with the operator's
 * config, so they live in a map of their own that `registry.nodeTypes` consults
 * after the built-ins.
 *
 * ## Type ids
 *
 * `<category>.plugin.<pluginId>.<name>`: the category prefix is what the
 * validator and the editor group on, `plugin` keeps a plugin from ever shadowing
 * a built-in, and the id keeps two plugins from sharing a name.
 *
 * Only triggers, conditions and actions are open to plugins. `flow.*` nodes
 * shape the interpreter itself (waiting, stopping, branching on clauses) and
 * stay ours.
 */

const {
	LIMITS,
	NODE_NAME,
	PluginError,
	SNOWFLAKE,
} = require('./constants');

const CATEGORIES = ['trigger', 'condition', 'action'];

/** Param field types a plugin may use: the ones whose value is plain data. */
const PARAM_TYPES = [
	'boolean',
	'channel',
	'channels',
	'duration',
	'emoji',
	'number',
	'priority',
	'role',
	'roles',
	'select',
	'text',
	'textarea',
	'url',
	'user',
];

/** Capabilities a plugin trigger may start a run with. */
const TRIGGER_PROVIDES = ['guild', 'actor', 'member', 'ticket', 'ticketChannel', 'channel', 'message'];

const OUTPUT = /^[a-z][A-Za-z0-9]{0,23}$/;
const PARAM_KEY = /^[a-z][A-Za-z0-9]{0,31}$/;

/** type id -> {pluginId, def, run, match}. Shared by every PluginManager in the process. */
const overlay = new Map();

const typeId = (category, pluginId, name) => `${category}.plugin.${pluginId}.${name}`;

/** The id a plugin's own variables are published under: `{<id>_<name>}`. */
const varPrefix = pluginId => pluginId.replace(/-/g, '_');

/**
 * Check a declaration and turn it into a registry entry.
 *
 * @param {string} pluginId
 * @param {object} decl what the plugin passed to `api.nodes.register`
 * @returns {{type: string, def: object, run: ?Function, match: ?Function}}
 * @throws {PluginError} `invalid_node`, naming the first problem
 */
function normalise(pluginId, decl) {
	const bad = message => new PluginError('invalid_node', `Node ${decl?.name ?? '?'}: ${message}`);
	if (!decl || typeof decl !== 'object') throw bad('not an object');
	if (typeof decl.name !== 'string' || !NODE_NAME.test(decl.name)) throw bad('name must be camelCase letters and digits');
	if (!CATEGORIES.includes(decl.category)) throw bad(`category must be one of ${CATEGORIES.join(', ')}`);
	if (typeof decl.label !== 'string' || !decl.label.trim() || decl.label.length > 60) throw bad('label is required (up to 60 characters)');
	if (decl.description !== undefined && (typeof decl.description !== 'string' || decl.description.length > 300)) throw bad('description is up to 300 characters');

	const isTrigger = decl.category === 'trigger';
	if (isTrigger && decl.run !== undefined) throw bad('a trigger has no run: it starts a run through api.triggers.fire');
	if (!isTrigger && typeof decl.run !== 'function') throw bad('run must be a function');
	if (decl.match !== undefined && (!isTrigger || typeof decl.match !== 'function')) throw bad('match is a function, and only for a trigger');
	if (decl.validate !== undefined && typeof decl.validate !== 'function') throw bad('validate must be a function');

	const outputs = decl.outputs ?? (decl.category === 'condition' ? ['true', 'false'] : ['out']);
	if (!Array.isArray(outputs) || outputs.length < 1 || outputs.length > 5 || outputs.some(o => typeof o !== 'string' || !OUTPUT.test(o)) || new Set(outputs).size !== outputs.length) {
		throw bad('outputs must be 1-5 distinct names');
	}

	const { FIELD_TYPES } = require('../automations/registry');
	const params = decl.params ?? [];
	if (!Array.isArray(params) || params.length > 20) throw bad('params must be a list of up to 20 fields');
	const seen = new Set();
	const fields = params.map(field => {
		if (!field || typeof field.key !== 'string' || !PARAM_KEY.test(field.key)) throw bad('every param needs a camelCase key');
		if (seen.has(field.key)) throw bad(`param ${field.key} is declared twice`);
		seen.add(field.key);
		if (!PARAM_TYPES.includes(field.type) || !(field.type in FIELD_TYPES)) throw bad(`param ${field.key}: type must be one of ${PARAM_TYPES.join(', ')}`);
		if (typeof field.label !== 'string' || !field.label.trim()) throw bad(`param ${field.key}: label is required`);
		if (field.type === 'select' && (!Array.isArray(field.options) || !field.options.length)) throw bad(`param ${field.key}: a select needs options`);
		// Copied field by field: a plugin must not smuggle a function or a getter
		// into a structure the catalogue endpoint serialises.
		const copy = {
			key: field.key,
			label: field.label.trim(),
			type: field.type,
		};
		for (const k of ['required', 'default', 'min', 'max', 'maxLength', 'help', 'options', 'channelTypes', 'showWhen']) {
			if (field[k] !== undefined) copy[k] = JSON.parse(JSON.stringify(field[k]));
		}
		return copy;
	});

	const { CAPABILITIES } = require('../automations/registry');
	const needs = decl.needs ?? [];
	if (!Array.isArray(needs) || needs.some(n => !CAPABILITIES.includes(n))) throw bad('needs must list known capabilities');
	// Only a trigger can say what the run holds: an action that claimed to
	// provide a channel would have to put one in the context, and a plugin has no
	// way to do that. The built-in nodes that do are ours.
	const provides = decl.provides ?? (isTrigger ? ['guild'] : []);
	if (!Array.isArray(provides) || (!isTrigger && provides.length) || provides.some(p => !TRIGGER_PROVIDES.includes(p))) {
		throw bad(`provides is for triggers only, from ${TRIGGER_PROVIDES.join(', ')}`);
	}
	if (isTrigger && !provides.includes('guild')) provides.push('guild');

	const type = typeId(decl.category, pluginId, decl.name);
	return {
		def: {
			category: decl.category,
			description: (decl.description ?? '').trim(),
			label: decl.label.trim(),
			needs: [...needs],
			onError: decl.onError === 'continue' ? 'continue' : 'stop',
			outputs: [...outputs],
			params: fields,
			plugin: pluginId,
			provides: [...provides],
			validate: decl.validate
				? (params, push, path, options) => {
					try {
						decl.validate(params, push, path, options);
					} catch (error) {
						push(path, 'plugin_validate_failed', `The plugin that provides this step could not check it: ${String(error?.message ?? error).slice(0, 120)}`);
					}
				}
				: undefined,
		},
		match: decl.match ?? null,
		run: decl.run ?? null,
		type,
	};
}

/** Register a plugin's node. Re-registering a name replaces it. */
function register(pluginId, decl) {
	const entry = normalise(pluginId, decl);
	if ([...overlay.values()].filter(e => e.pluginId === pluginId && e.type !== entry.type).length >= LIMITS.nodesPerPlugin) {
		throw new PluginError('too_many_nodes', `A plugin may add up to ${LIMITS.nodesPerPlugin} nodes`);
	}
	overlay.set(entry.type, {
		...entry,
		pluginId,
	});
	return entry.type;
}

/** Drop everything a plugin registered. */
function unregister(pluginId) {
	for (const [type, entry] of overlay) if (entry.pluginId === pluginId) overlay.delete(type);
}

/** The registry entry for a type, if a plugin owns it. */
const definition = type => overlay.get(type)?.def;

/** A plugin trigger's own filter. Never throws: a faulty one matches nothing. */
function matchesTrigger(node, payload) {
	const entry = overlay.get(node?.type);
	if (!entry) return false;
	if (!entry.match) return true;
	try {
		return entry.match(node.params ?? {}, Object.freeze({ ...payload })) === true;
	} catch {
		return false;
	}
}

/**
 * Variables a plugin hands to the run it starts: `{<id>_<name>}` in any message
 * the graph posts.
 *
 * Names and sizes are bounded and values are strings, so a plugin cannot
 * overwrite `{name}` or `{num}`, blow up a parked run's serialised state, or put
 * an object where a placeholder expects text.
 */
function cleanVars(pluginId, vars) {
	const out = {};
	if (!vars || typeof vars !== 'object') return out;
	for (const [name, value] of Object.entries(vars).slice(0, LIMITS.varsPerRun)) {
		if (!/^[a-z][a-z0-9]{0,23}$/.test(name)) continue;
		if (['string', 'number', 'boolean'].includes(typeof value)) out[`${varPrefix(pluginId)}_${name}`] = String(value).slice(0, LIMITS.varLength);
	}
	return out;
}

/** Ids a plugin may put on a trigger. Anything else is dropped, not coerced. */
function cleanIds(payload) {
	const out = {};
	for (const key of ['channelId', 'guildId', 'messageId', 'ticketId', 'userId']) {
		if (SNOWFLAKE.test(String(payload?.[key] ?? ''))) out[key] = String(payload[key]);
	}
	return out;
}

const withTimeout = (promise, ms, code) => {
	let timer;
	return Promise.race([
		promise,
		new Promise((_, reject) => {
			timer = setTimeout(() => reject(new PluginError(code, `${code} after ${ms} ms`)), ms);
		}),
	]).finally(() => clearTimeout(timer));
};

const STATUSES = ['ok', 'skip', 'stop'];

/**
 * Turn a plugin's answer into what the interpreter expects.
 *
 * A condition may answer with a boolean. Anything the interpreter would
 * misread (a handle the node does not declare, a status it does not know) is a
 * fault of the plugin and fails the node, rather than silently following no
 * edge or every edge.
 */
function normaliseResult(def, result) {
	if (result === undefined || result === null) return {};
	if (typeof result === 'boolean') {
		if (def.category !== 'condition') return {};
		return { handle: result ? 'true' : 'false' };
	}
	if (typeof result !== 'object') throw new PluginError('invalid_result', 'a node returns nothing, a boolean (conditions) or an object');
	const out = {};
	if (result.handle !== undefined) {
		if (!def.outputs.includes(result.handle)) throw new PluginError('invalid_handle', `"${String(result.handle).slice(0, 24)}" is not an output of this node`);
		out.handle = result.handle;
	}
	if (result.status !== undefined) {
		if (!STATUSES.includes(result.status)) throw new PluginError('invalid_result', 'status must be ok, skip or stop');
		out.status = result.status;
	}
	if (result.reason !== undefined) out.reason = String(result.reason).slice(0, 100);
	return out;
}

/**
 * The runner for a plugin node, in the shape `makeRunners` produces.
 *
 * @param {string} type
 * @param {(entry: object, node: object, ctx: object) => object} makeFacade
 *   builds what the plugin's `run` receives; supplied by the manager, which
 *   knows the plugin's grants
 * @returns {?Function}
 */
function runnerFor(type, makeFacade) {
	const entry = overlay.get(type);
	if (!entry) return null;
	if (entry.def.category === 'trigger') return async () => ({});

	return async (node, ctx) => {
		// Conditions only read; an action is held back by a test run, like every
		// built-in action.
		if (entry.def.category === 'action' && ctx.dryRun) return { reason: 'dry_run' };
		const facade = makeFacade(entry, node, ctx);
		const result = await withTimeout(Promise.resolve().then(() => entry.run(node.params ?? {}, facade)), LIMITS.runMs, 'plugin_timeout');
		return normaliseResult(entry.def, result);
	};
}

module.exports = {
	cleanIds,
	cleanVars,
	definition,
	matchesTrigger,
	normaliseResult,
	overlay,
	register,
	runnerFor,
	typeId,
	unregister,
	varPrefix,
	withTimeout,
};

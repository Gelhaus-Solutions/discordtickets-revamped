/**
 * `client.plugins`: finds, loads and stops plugins.
 *
 * ## Lifecycle
 *
 * ```
 * listed in config.yml ──► manifest read and checked ──► permissions covered by the grant
 *     ──► entry file required ──► activate(api) ──► active ──► deactivate() ──► stopped
 * ```
 *
 * A plugin runs only when `plugins.<id>` is in the operator's `config.yml`.
 * A folder in the data directory that is not listed is never read as code, only
 * reported. Every step is isolated: one plugin failing to load, activating or
 * stopping is logged and recorded in its status, and the others and the bot
 * carry on. Boot never waits on, or fails because of, a plugin.
 *
 * ## Processes
 *
 * Every process loads every plugin: a server's events and automation runs happen
 * on whichever process holds its shard, and a run resumed after a wait runs
 * wherever the workflow is placed, so the node must exist in all of them. What a
 * plugin keeps therefore lives in the database (`api.storage`), and
 * `api.runtime.primary` is true on exactly one process for work that must happen
 * once for the whole fleet.
 *
 * There is no hot reload. Node's module cache cannot be cleaned reliably, and a
 * plugin that is half-replaced is worse than one that waits for a restart.
 */

const fs = require('fs');
const path = require('path');
const { dataPath } = require('../paths');
const { isPublicBot } = require('../automations/errors');
const {
	LIMITS,
	PLUGIN_API_VERSION,
	PluginError,
} = require('./constants');
const { EventBus } = require('./events');
const {
	bind, buildFacets,
} = require('./facets');
const {
	missingGrants, validateManifest,
} = require('./manifest');
const nodes = require('./nodes');

const STATUS = {
	active: 'active',
	failed: 'failed',
	missing: 'missing',
	notEnabled: 'not_enabled',
	refused: 'refused',
	stopped: 'stopped',
};

/** Deep-freeze plain data, so a plugin cannot edit the operator's config object. */
function freeze(value) {
	if (value && typeof value === 'object') {
		for (const child of Object.values(value)) freeze(child);
		Object.freeze(value);
	}
	return value;
}

class PluginManager {
	/**
	 * @param {import('../../client')} client
	 * @param {object} [options]
	 * @param {string} [options.dir] where plugin folders live; default `<data>/plugins`
	 * @param {typeof fetch} [options.fetch] injectable, for tests
	 */
	constructor(client, options = {}) {
		this.client = client;
		this.dir = options.dir ?? dataPath('plugins');
		this.fetchImpl = options.fetch;
		this.bus = new EventBus(client.log);
		/** @type {Map<string, object>} id -> record, in activation order */
		this.plugins = new Map();
		this.started = false;
	}

	get log() {
		return this.client.log;
	}

	/** The `plugins` section of config.yml, as an id -> entry map. */
	configured() {
		const section = this.client.config?.plugins;
		if (!section || typeof section !== 'object' || Array.isArray(section)) return {};
		return Object.fromEntries(Object.entries(section).filter(([, entry]) => entry && typeof entry === 'object' && entry.enabled !== false));
	}

	/** Load every plugin the operator listed. Safe to call once; never throws. */
	async start() {
		if (this.started) return;
		this.started = true;

		const wanted = this.configured();
		let folders = [];
		try {
			folders = fs.readdirSync(this.dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name);
		} catch {
			// No plugins folder is the normal case.
		}

		for (const id of folders) {
			if (id in wanted) continue;
			this.plugins.set(id, {
				id,
				nodes: [],
				status: STATUS.notEnabled,
			});
			this.log.info('Plugin %s is installed but not listed under `plugins` in config.yml, so it is not loaded', id);
		}

		for (const [id, entry] of Object.entries(wanted)) {
			const record = await this.load(id, entry, folders.includes(id));
			this.plugins.set(id, record);
		}

		const active = [...this.plugins.values()].filter(p => p.status === STATUS.active).length;
		if (this.plugins.size) this.log.info('Plugins: %d active of %d found', active, this.plugins.size);
	}

	/** One plugin, from folder to activated. Returns its record; never throws. */
	async load(id, entry, present) {
		const record = {
			deactivators: [],
			id,
			nodes: [],
			permissions: [],
			status: STATUS.failed,
		};
		const fail = (status, reason) => {
			record.status = status;
			record.reason = reason;
			this.log.warn('Plugin %s not loaded: %s', id, reason);
			return record;
		};

		if (!present) return fail(STATUS.missing, `no folder named ${id} in ${this.dir}`);
		const folder = path.join(this.dir, id);

		let raw;
		try {
			raw = JSON.parse(fs.readFileSync(path.join(folder, 'plugin.json'), 'utf8'));
		} catch (error) {
			return fail(STATUS.refused, `plugin.json: ${error.code === 'ENOENT' ? 'not found' : 'not valid JSON'}`);
		}
		const {
			errors, manifest,
		} = validateManifest(raw, id);
		if (!manifest) return fail(STATUS.refused, `plugin.json: ${errors.join('; ')}`);
		Object.assign(record, {
			description: manifest.description,
			name: manifest.name,
			permissions: manifest.permissions,
			version: manifest.version,
		});

		const missing = missingGrants(manifest, entry.permissions);
		if (missing.length) return fail(STATUS.refused, `it asks for ${missing.join(', ')}, which config.yml does not grant under plugins.${id}.permissions`);

		let mod;
		try {
			const main = fs.realpathSync(path.join(folder, manifest.main));
			if (!main.startsWith(fs.realpathSync(folder) + path.sep)) throw new PluginError('invalid_main', 'main points outside the plugin folder');
			mod = require(main);
		} catch (error) {
			return fail(STATUS.failed, `could not load ${manifest.main}: ${error?.message ?? error}`);
		}
		const activate = mod?.activate ?? mod?.default?.activate;
		if (typeof activate !== 'function') return fail(STATUS.failed, `${manifest.main} does not export an activate function`);
		record.module = mod?.activate ? mod : mod.default;

		try {
			record.facets = buildFacets({
				client: this.client,
				fetchImpl: this.fetchImpl,
				plugin: manifest,
			});
			record.api = this.buildApi(record, manifest, entry);
			await nodes.withTimeout(Promise.resolve().then(() => activate.call(record.module, record.api)), LIMITS.activateMs, 'plugin_activate_timeout');
		} catch (error) {
			await this.teardown(record);
			return fail(STATUS.failed, `activate failed: ${error?.message ?? error}`);
		}

		record.status = STATUS.active;
		this.log.info('Plugin %s %s active (%d nodes; %s)', id, manifest.version, record.nodes.length, manifest.permissions.join(', ') || 'no permissions');
		return record;
	}

	/** The object a plugin receives in `activate`. */
	buildApi(record, manifest, entry) {
		const id = manifest.id;
		const log = Object.fromEntries(['debug', 'info', 'warn', 'error'].map(level => [
			level,
			(message, ...args) => (this.log[level] ?? this.log.info)?.(`[plugin ${id}] ${message}`, ...args),
		]));
		const shard = this.client.shardConfig;

		return Object.freeze({
			apiVersion: PLUGIN_API_VERSION,
			config: freeze(JSON.parse(JSON.stringify(entry.config ?? {}))),
			log: Object.freeze(log),
			nodes: Object.freeze({
				register: decl => {
					const type = nodes.register(id, decl);
					if (!record.nodes.includes(type)) record.nodes.push(type);
					return type;
				},
			}),
			on: (event, handler) => {
				const off = this.bus.subscribe({
					id,
					permissions: manifest.permissions,
				}, event, handler);
				record.deactivators.push(off);
				return off;
			},
			onDeactivate: fn => {
				if (typeof fn !== 'function') throw new PluginError('invalid_handler', 'onDeactivate takes a function');
				record.deactivators.push(fn);
			},
			plugin: Object.freeze({
				id,
				name: manifest.name,
				permissions: Object.freeze([...manifest.permissions]),
				version: manifest.version,
			}),
			runtime: Object.freeze({
				primary: shard?.primary ?? true,
				public: isPublicBot(),
				shardIds: shard?.ids ? Object.freeze([...shard.ids]) : null,
			}),
			triggers: Object.freeze({ fire: (name, payload) => this.fire(record, name, payload) }),
			...record.facets,
		});
	}

	/**
	 * `api.triggers.fire(name, payload)`: start the automations that listen for
	 * one of the plugin's own trigger nodes.
	 *
	 * Only a trigger the plugin registered itself, so a plugin cannot make the
	 * bot believe a ticket was created or a member joined.
	 */
	async fire(record, name, payload = {}) {
		const type = record.nodes.find(t => t.startsWith('trigger.') && t.endsWith(`.${name}`));
		if (!type) throw new PluginError('unknown_trigger', `${name} is not a trigger this plugin registered`);
		const ids = nodes.cleanIds(payload);
		if (!ids.guildId) throw new PluginError('invalid_guild', 'guildId must be a Discord id');

		const { emit } = require('../automations/dispatcher');
		await emit(this.client, type, {
			...ids,
			// Not persisted and not shown to other nodes: what the trigger's own
			// `match` reads to decide whether an automation's parameters fit.
			data: payload.data && typeof payload.data === 'object' ? freeze(JSON.parse(JSON.stringify(payload.data))) : {},
			vars: nodes.cleanVars(record.id, payload.vars),
		});
	}

	/** Remove everything a plugin put in the bot. Never throws. */
	async teardown(record) {
		nodes.unregister(record.id);
		this.bus.removePlugin(record.id);
		for (const fn of record.deactivators.splice(0).reverse()) {
			try {
				await fn();
			} catch (error) {
				this.log.warn('Plugin %s cleanup failed: %s', record.id, error?.message ?? error);
			}
		}
		record.nodes = [];
	}

	/** Stop every plugin, last started first. Never throws. */
	async stop() {
		for (const record of [...this.plugins.values()].reverse()) {
			if (record.status !== STATUS.active) continue;
			try {
				if (typeof record.module?.deactivate === 'function') {
					await nodes.withTimeout(Promise.resolve().then(() => record.module.deactivate()), LIMITS.deactivateMs, 'plugin_deactivate_timeout');
				}
			} catch (error) {
				this.log.warn('Plugin %s did not stop cleanly: %s', record.id, error?.message ?? error);
			}
			await this.teardown(record);
			record.status = STATUS.stopped;
		}
	}

	/**
	 * What a plugin node's `run` receives.
	 *
	 * Ids and values, never the live run context: a plugin gets what it needs to
	 * decide and to act in this server, and nothing that lets it reach another.
	 */
	facade(entry, node, ctx) {
		const record = this.plugins.get(entry.pluginId);
		const prefix = nodes.varPrefix(entry.pluginId);
		const vars = {};
		for (const [key, value] of Object.entries(ctx.vars ?? {})) if (typeof value === 'string') vars[key] = value;
		let set = 0;

		return Object.freeze({
			actorId: ctx.actorId,
			automationKey: ctx.automationKey,
			channelId: ctx.channelId,
			dryRun: Boolean(ctx.dryRun),
			guildId: ctx.guildId,
			log: record?.api?.log,
			messageId: ctx.messageId,
			nodeId: node.id,
			/** Text with `{name}`, `{num}` and the run's variables filled in. */
			render: text => require('../automations/actions').render(String(text ?? '').slice(0, 2000), ctx),
			runId: ctx.runId,
			/** Publish `{<plugin>_<name>}` to the nodes after this one. */
			setVar: (name, value) => {
				if (!/^[a-z][a-z0-9]{0,23}$/.test(String(name))) throw new PluginError('invalid_var', 'a variable name is lowercase letters and digits');
				if (++set > LIMITS.varsPerRun) throw new PluginError('too_many_vars', `A node may set up to ${LIMITS.varsPerRun} variables`);
				ctx.vars[`${prefix}_${name}`] = String(value ?? '').slice(0, LIMITS.varLength);
			},
			ticketId: ctx.ticketId,
			vars: Object.freeze(vars),
			...bind(record?.facets ?? {}, ctx.guildId),
		});
	}

	/** The interpreter's runner for a plugin node type, or undefined. */
	runnerFor(type) {
		return nodes.runnerFor(type, (entry, node, ctx) => this.facade(entry, node, ctx)) ?? undefined;
	}

	/** Called from the dispatcher for every trigger: tell the subscribers. */
	dispatch(triggerTypes, payload) {
		return this.bus.dispatch(triggerTypes, payload);
	}

	/** For the operator's status route: no code, no config values. */
	list() {
		return [...this.plugins.values()].map(p => ({
			description: p.description ?? '',
			id: p.id,
			name: p.name ?? p.id,
			nodes: [...(p.nodes ?? [])],
			permissions: [...(p.permissions ?? [])],
			reason: p.reason,
			status: p.status,
			version: p.version,
		}));
	}
}

module.exports = {
	PluginManager,
	STATUS,
};

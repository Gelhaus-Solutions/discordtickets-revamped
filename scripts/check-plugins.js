/**
 * Checks the plugin contract: the manifest, the permissions, the nodes a plugin
 * adds to the automation catalogue, the events it hears, the data it keeps and
 * the lifecycle that loads and stops it.
 *
 * Runs with a fake client and an in-memory database, and loads real plugin
 * folders written to a temporary directory, so the checks go through the same
 * code path an installed plugin does (manifest, grants, `require`, `activate`).
 * No Discord, Prisma, Temporal or network.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const lib = name => require(path.join(root, 'src', 'lib', name));

const constants = lib('plugins/constants');
const {
	validateManifest, missingGrants,
} = lib('plugins/manifest');
const pluginNodes = lib('plugins/nodes');
const { EventBus } = lib('plugins/events');
const { PluginStorage } = lib('plugins/storage');
const {
	buildFacets, bind,
} = lib('plugins/facets');
const {
	PluginManager, STATUS,
} = lib('plugins/manager');
const { GRAPH_VERSION } = lib('automations/errors');
const {
	NODE_TYPES, catalogue, needsOf, nodeTypes,
} = lib('automations/registry');
const {
	validateGraph, triggerNodes,
} = lib('automations/validate');
const {
	RUN, runFrom,
} = lib('automations/runtime');
const { Context } = lib('automations/context');
const { matches } = lib('automations/dispatcher');
// `temporal.js` refuses to load until the Temporal layer is built, and nothing
// here uses it: the real AutomationManager is exercised with the module stubbed.
require.cache[require.resolve(path.join(root, 'src', 'lib', 'temporal.js'))] = {
	exports: {},
	id: 'temporal-stub',
	loaded: true,
};
const { AutomationManager } = lib('automations/manager');
const { describeError } = lib('automations/errors');

let pass = 0;
const t = async (name, fn) => {
	try {
		await fn();
		pass++;
		console.log('  ok  ', name);
	} catch (e) {
		console.log('  FAIL', name, '\n       ', e.stack?.split('\n').slice(0, 3).join('\n        ') ?? e.message);
		process.exitCode = 1;
	}
};
const rejects = async (fn, code) => {
	try {
		await fn();
	} catch (error) {
		assert.strictEqual(error.code, code, `expected ${code}, got ${error.code ?? error.message}`);
		return;
	}
	assert.fail(`expected ${code}`);
};

/* ────────────────────────────────── helpers ────────────────────────────────── */

const GUILD = '111111111111111111';
const OTHER_GUILD = '222222222222222222';
const CHANNEL = '333333333333333333';

const logs = [];
const log = Object.fromEntries(['debug', 'info', 'warn', 'error', 'success'].map(l => [l, (...a) => logs.push([l, ...a])]));

/** An in-memory stand-in for the one Prisma model the store uses. */
function fakePrisma() {
	const rows = new Map();
	const k = w => `${w.pluginId}|${w.scope}|${w.key}`;
	const where = w => w.pluginId_scope_key ? k(w.pluginId_scope_key) : null;
	const prisma = {
		guilds: new Set([GUILD, OTHER_GUILD]),
		guild: {
			upsert: async ({ create }) => {
				prisma.guilds.add(create.id);
			},
		},
		pluginData: {
			count: async ({ where: w }) => [...rows.values()].filter(r => r.pluginId === w.pluginId && r.scope === w.scope).length,
			deleteMany: async ({ where: w }) => {
				const key = k(w);
				const had = rows.delete(key);
				return { count: had ? 1 : 0 };
			},
			findMany: async ({
				where: w, take,
			}) => [...rows.values()]
				.filter(r => r.pluginId === w.pluginId && r.scope === w.scope && r.key.startsWith(w.key.startsWith))
				.sort((a, b) => a.key.localeCompare(b.key))
				.slice(0, take)
				.map(r => ({ key: r.key })),
			findUnique: async ({ where: w }) => rows.get(where(w)) ?? null,
			rows,
			upsert: async ({
				create, update, where: w,
			}) => {
				const id = where(w);
				if (create.guildId && !prisma.guilds.has(create.guildId)) throw Object.assign(new Error('fk'), { code: 'P2003' });
				rows.set(id, rows.has(id) ? {
					...rows.get(id),
					...update,
				} : { ...create });
			},
		},
		ticket: {
			findFirst: async ({ where: w }) => (w.guildId === GUILD && w.id === '444444444444444444'
				? {
					guildId: GUILD,
					id: w.id,
					number: 7,
					open: true,
				}
				: null),
		},
	};
	return prisma;
}

function fakeClient(extra = {}) {
	const posted = [];
	const client = {
		automations: {
			getForGuild: async () => client.stored ?? [],
			run: async (automation, ctx, nodeId) => {
				client.runs.push({
					automation,
					ctx,
					nodeId,
				});
			},
		},
		config: { plugins: {} },
		guilds: {
			cache: new Map([[GUILD, {
				channels: {
					fetch: async id => (id === CHANNEL
						? {
							guildId: GUILD,
							isTextBased: () => true,
							send: async message => {
								posted.push(message);
								return { id: '555555555555555555' };
							},
						}
						: id === '666666666666666666'
							? {
								guildId: OTHER_GUILD,
								isTextBased: () => true,
								send: async () => ({ id: 'x' }),
							}
							: null),
				},
			}]]),
		},
		keyv: {
			get: async () => undefined,
			set: async () => undefined,
		},
		log,
		posted,
		prisma: fakePrisma(),
		runs: [],
		...extra,
	};
	return client;
}

let seq = 0;
const node = (type, params = {}, id) => ({
	id: id ?? `n${++seq}`,
	params,
	position: {
		x: 0,
		y: 0,
	},
	type,
});
const edge = (from, to, fromHandle = 'out') => ({
	from,
	fromHandle,
	id: `e${++seq}`,
	to,
});
const graph = (nodes, edges = []) => ({
	edges,
	nodes,
	version: GRAPH_VERSION,
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-plugins-'));
let folderSeq = 0;
/** Write a plugin folder and return its id. */
function plugin(files, {
	id = `fx-${++folderSeq}`, manifest = {},
} = {}) {
	const dir = path.join(tmp, 'plugins', id);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({
		apiVersion: 1,
		id,
		name: `Fixture ${id}`,
		version: '1.0.0',
		...manifest,
	}));
	for (const [name, source] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), source);
	return id;
}

const ECHO = `
exports.activate = api => {
	api.nodes.register({ name: 'ping', category: 'trigger', label: 'Ping', params: [{ key: 'word', label: 'Word', type: 'text' }],
		match: (params, payload) => !params.word || payload.data?.word === params.word });
	api.nodes.register({ name: 'echo', category: 'action', label: 'Echo', needs: ['guild'],
		params: [{ key: 'text', label: 'Text', type: 'text', required: true }],
		run: async (params, ctx) => { ctx.setVar('said', params.text); return { reason: 'said ' + params.text }; } });
	api.nodes.register({ name: 'isEven', category: 'condition', label: 'Is even', params: [{ key: 'n', label: 'N', type: 'number' }],
		run: params => params.n % 2 === 0 });
};
`;

const reset = () => {
	for (const type of [...pluginNodes.overlay.keys()]) pluginNodes.overlay.delete(type);
};

(async () => {
	/* ───────────────────────────── manifest & grants ──────────────────────────── */

	console.log('\nmanifest\n');

	const good = {
		apiVersion: 1,
		id: 'weather',
		name: 'Weather',
		permissions: ['storage'],
		version: '1.2.3',
	};
	await t('a complete manifest is accepted and normalised', () => {
		const {
			errors, manifest,
		} = validateManifest(good, 'weather');
		assert.deepStrictEqual(errors, []);
		assert.strictEqual(manifest.main, 'index.js');
		assert.deepStrictEqual(manifest.hosts, []);
	});
	await t('the id must match the folder', () => {
		assert.ok(validateManifest(good, 'other').errors.some(e => /match the folder/.test(e)));
	});
	await t('an id that could break a node type is refused', () => {
		for (const id of ['Weather', 'a', '1a', 'a.b', 'a_b', 'x'.repeat(33)]) {
			assert.ok(validateManifest({
				...good,
				id,
			}, id).errors.length, id);
		}
	});
	await t('apiVersion must equal this bot\'s', () => {
		assert.ok(validateManifest({
			...good,
			apiVersion: 2,
		}, 'weather').errors.some(e => /apiVersion/.test(e)));
		assert.ok(validateManifest({
			...good,
			apiVersion: undefined,
		}, 'weather').errors.length);
	});
	await t('version must be semver', () => {
		assert.ok(validateManifest({
			...good,
			version: 'latest',
		}, 'weather').errors.length);
	});
	await t('unknown permissions are refused', () => {
		assert.ok(validateManifest({
			...good,
			permissions: ['root'],
		}, 'weather').errors.some(e => /unknown permissions: root/.test(e)));
	});
	await t('messages:content needs events:messages', () => {
		assert.ok(validateManifest({
			...good,
			permissions: ['messages:content'],
		}, 'weather').errors.length);
		assert.deepStrictEqual(validateManifest({
			...good,
			permissions: ['events:messages', 'messages:content'],
		}, 'weather').errors, []);
	});
	await t('http needs hosts, and hosts need http', () => {
		assert.ok(validateManifest({
			...good,
			permissions: ['http'],
		}, 'weather').errors.length);
		assert.ok(validateManifest({
			...good,
			hosts: ['api.example.com'],
		}, 'weather').errors.length);
		assert.deepStrictEqual(validateManifest({
			...good,
			hosts: ['api.example.com'],
			permissions: ['http'],
		}, 'weather').errors, []);
	});
	await t('hosts must be hostnames', () => {
		for (const host of ['https://a.example.com', 'a.example.com/x', '127.0.0.1', 'localhost', '*.example.com', 'a b.com']) {
			assert.ok(validateManifest({
				...good,
				hosts: [host],
				permissions: ['http'],
			}, 'weather').errors.length, host);
		}
	});
	await t('main cannot leave the folder', () => {
		for (const main of ['../x.js', '/etc/x.js', 'a/../../x.js', 'x.json', 5]) {
			assert.ok(validateManifest({
				...good,
				main,
			}, 'weather').errors.length, String(main));
		}
	});
	await t('a manifest that is not an object is refused', () => {
		for (const raw of [null, [], 'x', 4]) assert.ok(validateManifest(raw, 'x').errors.length);
	});
	await t('grants must cover everything the manifest asks for', () => {
		const { manifest } = validateManifest({
			...good,
			permissions: ['storage', 'http'],
			hosts: ['a.example.com'],
		}, 'weather');
		assert.deepStrictEqual(missingGrants(manifest, ['storage']), ['http']);
		assert.deepStrictEqual(missingGrants(manifest, ['storage', 'http', 'tickets:read']), []);
		assert.deepStrictEqual(missingGrants(manifest, undefined), ['storage', 'http']);
		assert.deepStrictEqual(missingGrants(manifest, 'storage'), ['storage', 'http']);
	});
	await t('every event maps to a known permission', () => {
		for (const permission of Object.values(constants.EVENT_PERMISSIONS)) assert.ok(permission in constants.PERMISSIONS, permission);
	});

	/* ───────────────────────────────── nodes ──────────────────────────────────── */

	console.log('\nnodes\n');

	const action = (over = {}) => ({
		category: 'action',
		label: 'Say',
		name: 'say',
		params: [{
			key: 'text',
			label: 'Text',
			type: 'text',
		}],
		run: async () => ({}),
		...over,
	});

	await t('a node is registered under category.plugin.<id>.<name>', () => {
		reset();
		assert.strictEqual(pluginNodes.register('weather', action()), 'action.plugin.weather.say');
		assert.ok(nodeTypes['action.plugin.weather.say']);
		assert.strictEqual(NODE_TYPES['action.plugin.weather.say'], undefined, 'built-ins stay built-ins');
		assert.strictEqual(nodeTypes['action.plugin.weather.say'].plugin, 'weather');
		reset();
	});
	await t('a built-in is never shadowed', () => {
		reset();
		pluginNodes.register('weather', action());
		assert.ok(nodeTypes['action.role.add'] === NODE_TYPES['action.role.add']);
		reset();
	});
	await t('flow nodes are not open to plugins', () => {
		assert.throws(() => pluginNodes.register('weather', action({ category: 'flow' })), e => e.code === 'invalid_node');
	});
	await t('bad declarations are refused with the first problem named', () => {
		const bad = [
			[{ name: 'Say' }, /name/],
			[{ name: 'a.b' }, /name/],
			[{ label: '' }, /label/],
			[{ run: undefined }, /run/],
			[{ run: 'x' }, /run/],
			[{ outputs: [] }, /outputs/],
			[{ outputs: ['a', 'a'] }, /outputs/],
			[{ outputs: ['a', 'b', 'c', 'd', 'e', 'f'] }, /outputs/],
			[{ outputs: ['not valid'] }, /outputs/],
			[{ needs: ['root'] }, /needs/],
			[{ provides: ['channel'] }, /provides/],
			[{
				params: [{
					key: 'a',
					label: 'A',
					type: 'layout',
				}],
			}, /type/],
			[{
				params: [{
					key: 'a',
					label: 'A',
					type: 'regex',
				}],
			}, /type/],
			[{
				params: [{
					key: 'a',
					label: 'A',
					type: 'text',
				}, {
					key: 'a',
					label: 'A',
					type: 'text',
				}],
			}, /twice/],
			[{
				params: [{
					key: 'A b',
					label: 'A',
					type: 'text',
				}],
			}, /key/],
			[{
				params: [{
					key: 'a',
					label: 'A',
					type: 'select',
				}],
			}, /options/],
			[{ validate: 'x' }, /validate/],
			[{ match: () => true }, /match/],
		];
		for (const [over, pattern] of bad) {
			assert.throws(() => pluginNodes.register('weather', action(over)), e => e.code === 'invalid_node' && pattern.test(e.message), JSON.stringify(Object.keys(over)));
		}
		assert.throws(() => pluginNodes.register('weather', null), e => e.code === 'invalid_node');
		reset();
	});
	await t('a trigger cannot have a run, and gets guild by default', () => {
		assert.throws(() => pluginNodes.register('weather', {
			category: 'trigger',
			label: 'T',
			name: 't',
			run: () => {},
		}), e => e.code === 'invalid_node');
		pluginNodes.register('weather', {
			category: 'trigger',
			label: 'T',
			name: 't',
			provides: ['ticket'],
		});
		assert.deepStrictEqual(nodeTypes['trigger.plugin.weather.t'].provides, ['ticket', 'guild']);
		reset();
	});
	await t('a condition defaults to true and false outputs', () => {
		pluginNodes.register('weather', {
			category: 'condition',
			label: 'C',
			name: 'c',
			run: () => true,
		});
		assert.deepStrictEqual(nodeTypes['condition.plugin.weather.c'].outputs, ['true', 'false']);
		reset();
	});
	await t('param declarations are copied, not shared', () => {
		const field = {
			key: 'a',
			label: 'A',
			type: 'text',
			evil: () => {},
		};
		pluginNodes.register('weather', action({ params: [field] }));
		const stored = nodeTypes['action.plugin.weather.say'].params[0];
		assert.strictEqual(stored.evil, undefined);
		assert.notStrictEqual(stored, field);
		reset();
	});
	await t('a plugin may add up to the node limit', () => {
		for (let i = 0; i < constants.LIMITS.nodesPerPlugin; i++) pluginNodes.register('weather', action({ name: `n${i}` }));
		assert.throws(() => pluginNodes.register('weather', action({ name: 'overflow' })), e => e.code === 'too_many_nodes');
		pluginNodes.register('weather', action({ name: 'n0' })); // replacing is not adding
		pluginNodes.register('other', action({ name: 'n0' })); // another plugin has its own allowance
		reset();
	});
	await t('unregister removes only that plugin\'s nodes', () => {
		pluginNodes.register('a-one', action());
		pluginNodes.register('b-two', action());
		pluginNodes.unregister('a-one');
		assert.ok(!nodeTypes['action.plugin.a-one.say']);
		assert.ok(nodeTypes['action.plugin.b-two.say']);
		reset();
	});

	/* ──────────────────────── the plugin node as an automation step ───────────── */

	console.log('\nautomation integration\n');

	const setup = () => {
		reset();
		pluginNodes.register('weather', {
			category: 'trigger',
			label: 'Ping',
			name: 'ping',
			match: (params, payload) => !params.word || payload.data?.word === params.word,
			params: [{
				key: 'word',
				label: 'Word',
				type: 'text',
			}],
		});
		pluginNodes.register('weather', action({
			name: 'echo',
			needs: ['guild'],
			params: [{
				key: 'text',
				label: 'Text',
				required: true,
				type: 'text',
			}],
		}));
	};
	const pingGraph = () => {
		const trigger = node('trigger.plugin.weather.ping', { word: 'hi' }, 't');
		const echo = node('action.plugin.weather.echo', { text: 'x' }, 'a');
		return graph([trigger, echo], [edge('t', 'a')]);
	};

	await t('the validator accepts a graph made of plugin nodes', () => {
		setup();
		validateGraph(pingGraph());
		assert.strictEqual(triggerNodes(pingGraph()).length, 1);
	});
	await t('it applies the node\'s own param schema', () => {
		setup();
		const g = pingGraph();
		g.nodes[1].params = {};
		assert.throws(() => validateGraph(g), e => e.errors.some(x => /text/.test(x.path)));
		g.nodes[1].params = { text: 5 };
		assert.throws(() => validateGraph(g), e => e.errors.some(x => x.type === 'not_a_string' || x.code === 'not_a_string'));
	});
	await t('the capability walk uses a plugin trigger\'s provides', () => {
		setup();
		pluginNodes.register('weather', action({
			name: 'needsTicket',
			needs: ['ticket'],
		}));
		const g = graph([node('trigger.plugin.weather.ping', {}, 't'), node('action.plugin.weather.needsTicket', {}, 'a')], [edge('t', 'a')]);
		assert.throws(() => validateGraph(g), e => e.errors.some(x => x.code === 'missing_context'));
		assert.deepStrictEqual(needsOf({
			params: {},
			type: 'action.plugin.weather.needsTicket',
		}), ['ticket']);
	});
	await t('a plugin node whose plugin is gone is refused at save, naming the plugin', () => {
		setup();
		const g = pingGraph();
		reset();
		try {
			validateGraph(g);
			assert.fail('expected a refusal');
		} catch (error) {
			const { body } = describeError(error);
			assert.ok(body.errors.some(e => e.type === 'unknown_type' && /plugin/.test(e.message)), JSON.stringify(body));
		}
	});
	await t('a plugin node\'s own cross-field validate runs, and a throwing one is a validation error, not a crash', () => {
		setup();
		pluginNodes.register('weather', action({
			name: 'checked',
			validate: (params, push, path) => {
				if (params.text === 'no') push(path, 'bad_text', 'no is not allowed');
				if (params.text === 'boom') throw new Error('boom');
			},
		}));
		const make = text => graph([node('trigger.plugin.weather.ping', {}, 't'), node('action.plugin.weather.checked', { text }, 'a')], [edge('t', 'a')]);
		validateGraph(make('ok'));
		assert.throws(() => validateGraph(make('no')), e => e.errors.some(x => x.code === 'bad_text'));
		assert.throws(() => validateGraph(make('boom')), e => e.errors.some(x => x.code === 'plugin_validate_failed'));
	});
	await t('the catalogue lists plugin nodes with their plugin, and the built-in set is unchanged', () => {
		setup();
		const types = catalogue().types;
		assert.strictEqual(types.find(x => x.type === 'action.plugin.weather.echo').plugin, 'weather');
		assert.strictEqual(types.find(x => x.type === 'action.role.add').plugin, undefined);
		assert.ok(catalogue().categories.trigger.includes('trigger.plugin.weather.ping'));
		assert.doesNotThrow(() => JSON.stringify(catalogue()), 'serialisable');
		assert.ok(!Object.keys(NODE_TYPES).some(x => x.includes('.plugin.')));
		reset();
		assert.ok(!catalogue().types.some(x => x.plugin));
	});

	await t('matches() hands a plugin trigger to its own filter', () => {
		setup();
		const n = node('trigger.plugin.weather.ping', { word: 'hi' });
		assert.strictEqual(matches(n, { data: { word: 'hi' } }), true);
		assert.strictEqual(matches(n, { data: { word: 'no' } }), false);
		assert.strictEqual(matches(node('trigger.plugin.weather.ping', {}), {}), true);
	});
	await t('a trigger filter that throws or answers loosely matches nothing', () => {
		reset();
		pluginNodes.register('weather', {
			category: 'trigger',
			label: 'T',
			match: () => {
				throw new Error('x');
			},
			name: 'a',
		});
		pluginNodes.register('weather', {
			category: 'trigger',
			label: 'T',
			match: () => 'yes',
			name: 'b',
		});
		assert.strictEqual(matches(node('trigger.plugin.weather.a'), {}), false);
		assert.strictEqual(matches(node('trigger.plugin.weather.b'), {}), false);
		reset();
	});
	await t('a filter cannot change the payload it is given', () => {
		reset();
		const payload = { guildId: GUILD };
		pluginNodes.register('weather', {
			category: 'trigger',
			label: 'T',
			match: (p, pl) => {
				try {
					pl.guildId = 'x';
				} catch { /* strict */ }
				return true;
			},
			name: 'a',
		});
		pluginNodes.matchesTrigger(node('trigger.plugin.weather.a'), payload);
		assert.strictEqual(payload.guildId, GUILD);
		reset();
	});

	/* ─────────────────────────── running a plugin's nodes ─────────────────────── */

	console.log('\nrunning\n');

	/** A manager whose plugins are the ones registered by `declare`. */
	const hosted = async (files, {
		permissions = [], manifest = {}, config = {},
	} = {}) => {
		reset();
		const id = plugin(files, {
			manifest: {
				permissions,
				...manifest,
			},
		});
		const client = fakeClient();
		client.config.plugins = {
			[id]: {
				config,
				permissions,
			},
		};
		client.plugins = new PluginManager(client, {
			dir: path.join(tmp, 'plugins'),
			fetch: client.fetch,
		});
		client.automationsReal = new AutomationManager(client);
		await client.plugins.start();
		return {
			client,
			id,
		};
	};
	const runGraph = async (client, g, startId, state = {}) => {
		const ctx = new Context(client, {
			guildId: GUILD,
			ticketId: null,
			triggerType: 'x',
			...state,
		});
		const result = await runFrom(g, ctx, [startId], { runners: client.automationsReal.runners });
		return {
			ctx,
			result,
		};
	};

	await t('a plugin action runs through the interpreter and sets variables for later nodes', async () => {
		const {
			client, id,
		} = await hosted({ 'index.js': ECHO });
		assert.strictEqual(client.plugins.list()[0].status, STATUS.active, JSON.stringify(client.plugins.list()));
		const g = graph([
			node(`trigger.plugin.${id}.ping`, {}, 't'),
			node(`action.plugin.${id}.echo`, { text: 'hello' }, 'a'),
		], [edge('t', 'a')]);
		validateGraph(g);
		const {
			ctx, result,
		} = await runGraph(client, g, 't');
		assert.strictEqual(result.status, RUN.success, JSON.stringify(result));
		assert.strictEqual(result.steps.find(s => s.n === 'a').r, 'said hello');
		assert.strictEqual(ctx.vars[`${id.replace(/-/g, '_')}_said`], 'hello');
	});
	await t('a plugin condition answers with a boolean and the right branch runs', async () => {
		const {
			client, id,
		} = await hosted({ 'index.js': ECHO });
		const g = graph([
			node(`trigger.plugin.${id}.ping`, {}, 't'),
			node(`condition.plugin.${id}.isEven`, { n: 4 }, 'c'),
			node(`action.plugin.${id}.echo`, { text: 'even' }, 'yes'),
			node(`action.plugin.${id}.echo`, { text: 'odd' }, 'no'),
		], [edge('t', 'c'), edge('c', 'yes', 'true'), edge('c', 'no', 'false')]);
		validateGraph(g);
		const { result } = await runGraph(client, g, 't');
		assert.ok(result.steps.some(s => s.n === 'yes' && s.s === 'ok'));
		assert.ok(!result.steps.some(s => s.n === 'no'));
	});
	await t('a test run does not run a plugin action, but still evaluates a condition', async () => {
		const {
			client, id,
		} = await hosted({
			'index.js': `exports.activate = api => {
				api.nodes.register({ name: 'act', category: 'action', label: 'A', run: () => { global.__dt_plugin_ran = true; } });
			};`,
		});
		global.__dt_plugin_ran = false;
		const g = graph([node(`trigger.plugin.${id}.ping`, {}, 't'), node(`action.plugin.${id}.act`, {}, 'a')], [edge('t', 'a')]);
		g.nodes[0].type = 'trigger.schedule.cron';
		g.nodes[0].params = {
			cron: '*/5 * * * *',
			timezone: 'UTC',
		};
		const ctx = new Context(client, { guildId: GUILD });
		ctx.dryRun = true;
		const result = await runFrom(g, ctx, ['t'], { runners: client.automationsReal.runners });
		assert.strictEqual(global.__dt_plugin_ran, false);
		assert.strictEqual(result.steps.find(s => s.n === 'a').r, 'dry_run');
	});
	await t('a plugin that throws stops its branch, and the run records the node', async () => {
		const {
			client, id,
		} = await hosted({
			'index.js': `exports.activate = api => {
				api.nodes.register({ name: 'boom', category: 'action', label: 'B', run: () => { throw new Error('nope'); } });
				api.nodes.register({ name: 'ok', category: 'action', label: 'O', run: () => ({}) });
			};`,
		});
		const g = graph([
			node('trigger.member.joined', {}, 't'),
			node(`action.plugin.${id}.boom`, {}, 'b'),
			node(`action.plugin.${id}.ok`, {}, 'o'),
		], [edge('t', 'b'), edge('t', 'o')]);
		const { result } = await runGraph(client, g, 't');
		assert.strictEqual(result.status, RUN.failed);
		assert.ok(result.error.endsWith(':b'));
		assert.ok(result.steps.some(s => s.n === 'o' && s.s === 'ok'), 'the sibling branch still ran');
		assert.strictEqual(result.steps.find(s => s.n === 'b').e, 'nope');
	});
	await t('an answer the interpreter would misread fails the node', async () => {
		const {
			client, id,
		} = await hosted({
			'index.js': `exports.activate = api => {
				api.nodes.register({ name: 'badHandle', category: 'action', label: 'B', run: () => ({ handle: 'elsewhere' }) });
				api.nodes.register({ name: 'badStatus', category: 'action', label: 'S', run: () => ({ status: 'maybe' }) });
				api.nodes.register({ name: 'badType', category: 'action', label: 'T', run: () => 5 });
			};`,
		});
		for (const name of ['badHandle', 'badStatus', 'badType']) {
			const g = graph([node('trigger.member.joined', {}, 't'), node(`action.plugin.${id}.${name}`, {}, 'a')], [edge('t', 'a')]);
			const { result } = await runGraph(client, g, 't');
			assert.strictEqual(result.status, RUN.failed, name);
			assert.ok(/invalid_/.test(result.error), `${name}: ${result.error}`);
		}
	});
	await t('a slow plugin is cut off', async () => {
		await rejects(() => pluginNodes.withTimeout(new Promise(() => {}), 20, 'plugin_timeout'), 'plugin_timeout');
		assert.strictEqual(await pluginNodes.withTimeout(Promise.resolve(3), 20, 'plugin_timeout'), 3);
	});
	await t('a stored graph whose plugin node has gone fails that branch, not the process', async () => {
		reset();
		const client = fakeClient();
		client.automationsReal = new AutomationManager(client);
		client.plugins = new PluginManager(client, { dir: path.join(tmp, 'none') });
		const g = graph([
			node('trigger.member.joined', {}, 't'),
			node('action.plugin.gone.thing', {}, 'x'),
			node('flow.noop', {}, 'n'),
		], [edge('t', 'x'), edge('t', 'n')]);
		const { result } = await runGraph(client, g, 't');
		assert.strictEqual(result.status, RUN.failed);
		assert.strictEqual(result.error, 'unknown_type:x');
		assert.ok(result.steps.some(s => s.n === 'n' && s.s === 'ok'));
	});
	await t('setVar is bounded and cannot overwrite a built-in variable', async () => {
		const {
			client, id,
		} = await hosted({
			'index.js': `exports.activate = api => {
				api.nodes.register({ name: 'vars', category: 'action', label: 'V', run: (p, ctx) => {
					for (const bad of ['name', 'Name', 'a b', '', '1x']) { try { ctx.setVar(bad, 'x'); global.__dt_leak = bad; } catch (e) { /* refused */ } }
					ctx.setVar('long', 'y'.repeat(5000));
				} });
			};`,
		});
		global.__dt_leak = undefined;
		const g = graph([node('trigger.member.joined', {}, 't'), node(`action.plugin.${id}.vars`, {}, 'a')], [edge('t', 'a')]);
		const { ctx } = await runGraph(client, g, 't', { vars: { name: 'Real' } });
		assert.strictEqual(ctx.vars.name, 'Real');
		assert.strictEqual(global.__dt_leak, 'name', 'a valid lowercase name is allowed, namespaced');
		assert.strictEqual(ctx.vars[`${id.replace(/-/g, '_')}_name`], 'x');
		assert.strictEqual(ctx.vars[`${id.replace(/-/g, '_')}_long`].length, constants.LIMITS.varLength);
		assert.deepStrictEqual(Object.keys(ctx.vars).filter(k => !k.startsWith(id.replace(/-/g, '_')) && k !== 'name'), []);
	});

	/* ──────────────────────────── plugin triggers ──────────────────────────────── */

	console.log('\ntriggers\n');

	await t('fire() starts the automations that use the plugin\'s trigger, with cleaned ids and namespaced vars', async () => {
		const {
			client, id,
		} = await hosted({
			'index.js': `exports.activate = api => {
				api.nodes.register({ name: 'ping', category: 'trigger', label: 'Ping', params: [{ key: 'word', label: 'W', type: 'text' }],
					match: (p, payload) => !p.word || payload.data.word === p.word });
				api.nodes.register({ name: 'done', category: 'action', label: 'D', run: () => ({}) });
				global.__dt_fire = (name, payload) => api.triggers.fire(name, payload);
			};`,
		});
		const g = graph([node(`trigger.plugin.${id}.ping`, { word: 'hi' }, 't'), node(`action.plugin.${id}.done`, {}, 'a')], [edge('t', 'a')]);
		client.stored = [{
			graph: g,
			id: 1,
			key: 'k1',
		}];

		await global.__dt_fire('ping', {
			channelId: CHANNEL,
			data: { word: 'hi' },
			guildId: GUILD,
			ticketId: 'not-an-id',
			userId: '777777777777777777',
			vars: {
				city: 'Berlin',
				Bad: 'x',
				obj: { a: 1 },
			},
		});
		assert.strictEqual(client.runs.length, 1);
		const {
			ctx, nodeId,
		} = client.runs[0];
		assert.strictEqual(nodeId, 't');
		assert.strictEqual(ctx.guildId, GUILD);
		assert.strictEqual(ctx.actorId, '777777777777777777');
		assert.strictEqual(ctx.ticketId, null, 'a bad id is dropped');
		const prefix = id.replace(/-/g, '_');
		assert.deepStrictEqual(ctx.vars, { [`${prefix}_city`]: 'Berlin' });

		await global.__dt_fire('ping', {
			data: { word: 'other' },
			guildId: GUILD,
		});
		assert.strictEqual(client.runs.length, 1, 'the trigger\'s own filter said no');
	});
	await t('fire() refuses a trigger the plugin did not register, and a missing server', async () => {
		const { id } = await hosted({
			'index.js': `exports.activate = api => {
				api.nodes.register({ name: 'ping', category: 'trigger', label: 'Ping' });
				global.__dt_fire = (name, payload) => api.triggers.fire(name, payload);
			};`,
		});
		void id;
		await rejects(() => global.__dt_fire('created', { guildId: GUILD }), 'unknown_trigger');
		await rejects(() => global.__dt_fire('ping', {}), 'invalid_guild');
		await rejects(() => global.__dt_fire('ping', { guildId: 'abc' }), 'invalid_guild');
	});

	/* ────────────────────────────────── events ─────────────────────────────────── */

	console.log('\nevents\n');

	const plug = (permissions, id = 'p-one') => ({
		id,
		permissions,
	});
	await t('a plugin needs the permission for the event it subscribes to', () => {
		const bus = new EventBus(log);
		assert.throws(() => bus.subscribe(plug([]), 'ticket.created', () => {}), e => e.code === 'permission_denied');
		assert.throws(() => bus.subscribe(plug(['events:tickets']), 'member.joined', () => {}), e => e.code === 'permission_denied');
		assert.throws(() => bus.subscribe(plug(['events:tickets']), 'button.pressed', () => {}), e => e.code === 'unknown_event');
		assert.throws(() => bus.subscribe(plug(['events:tickets']), 'schedule.cron', () => {}), e => e.code === 'unknown_event');
		assert.throws(() => bus.subscribe(plug(['events:tickets']), 'ticket.created', 'x'), e => e.code === 'invalid_handler');
		bus.subscribe(plug(['events:tickets']), 'ticket.created', () => {});
	});
	await t('a handler sees ids only: no interaction, no content, no unknown field', async () => {
		const bus = new EventBus(log);
		const seen = [];
		bus.subscribe(plug(['events:messages']), 'message.created', e => {
			seen.push(e);
		});
		await Promise.all(bus.dispatch(['trigger.message.created', 'trigger.bot.command'], {
			channelId: CHANNEL,
			content: 'secret',
			embedText: 'secret',
			guildId: GUILD,
			interaction: { token: 'x' },
			isBot: false,
			messageId: '1',
			userId: '2',
			webhookId: 'w',
		}));
		assert.strictEqual(seen.length, 1, 'only the event it subscribed to');
		assert.deepStrictEqual(Object.keys(seen[0]).sort(), ['channelId', 'guildId', 'isBot', 'messageId', 'name', 'userId']);
		assert.strictEqual(seen[0].name, 'message.created');
	});
	await t('messages:content adds the text, and only on message events', async () => {
		const bus = new EventBus(log);
		const seen = [];
		bus.subscribe(plug(['events:messages', 'messages:content']), 'message.created', e => {
			seen.push(e);
		});
		bus.subscribe(plug(['events:tickets', 'events:messages', 'messages:content']), 'ticket.created', e => {
			seen.push(e);
		});
		await Promise.all(bus.dispatch('trigger.message.created', {
			content: 'hi',
			embedText: 'e',
			guildId: GUILD,
		}));
		await Promise.all(bus.dispatch('trigger.ticket.created', {
			content: 'hi',
			guildId: GUILD,
		}));
		assert.strictEqual(seen[0].content, 'hi');
		assert.strictEqual(seen[0].embedText, 'e');
		assert.strictEqual(seen[1].content, undefined);
	});
	await t('an event object is frozen, and one handler cannot affect another', async () => {
		const bus = new EventBus(log);
		let second;
		bus.subscribe(plug(['events:tickets']), 'ticket.created', e => {
			try {
				e.guildId = 'x';
			} catch { /* strict */ }
		});
		bus.subscribe(plug(['events:tickets'], 'p-two'), 'ticket.created', e => {
			second = e.guildId;
		});
		await Promise.all(bus.dispatch('trigger.ticket.created', { guildId: GUILD }));
		assert.strictEqual(second, GUILD);
	});
	await t('a handler that throws or hangs never reaches the caller, and the rest still run', async () => {
		logs.length = 0;
		const bus = new EventBus(log);
		let ran = false;
		bus.subscribe(plug(['events:tickets']), 'ticket.created', () => {
			throw new Error('bad');
		});
		bus.subscribe(plug(['events:tickets'], 'p-two'), 'ticket.created', async () => {
			throw new Error('bad async');
		});
		bus.subscribe(plug(['events:tickets'], 'p-three'), 'ticket.created', () => {
			ran = true;
		});
		const settled = await Promise.allSettled(bus.dispatch('trigger.ticket.created', { guildId: GUILD }));
		assert.ok(settled.every(s => s.status === 'fulfilled'));
		assert.ok(ran);
		assert.strictEqual(logs.filter(l => l[0] === 'warn').length, 2);
	});
	await t('a repeating fault is logged once a minute, not every event', async () => {
		logs.length = 0;
		const bus = new EventBus(log);
		bus.subscribe(plug(['events:tickets']), 'ticket.created', () => {
			throw new Error('bad');
		});
		for (let i = 0; i < 20; i++) await Promise.all(bus.dispatch('trigger.ticket.created', { guildId: GUILD }));
		assert.strictEqual(logs.filter(l => l[0] === 'warn').length, 1);
	});
	await t('removePlugin and unsubscribe stop delivery', async () => {
		const bus = new EventBus(log);
		let n = 0;
		const off = bus.subscribe(plug(['events:tickets']), 'ticket.created', () => {
			n++;
		});
		bus.subscribe(plug(['events:tickets'], 'p-two'), 'ticket.created', () => {
			n += 10;
		});
		off();
		await Promise.all(bus.dispatch('trigger.ticket.created', {}));
		assert.strictEqual(n, 10);
		bus.removePlugin('p-two');
		await Promise.all(bus.dispatch('trigger.ticket.created', {}));
		assert.strictEqual(n, 10);
	});
	await t('with nobody listening dispatch schedules nothing', () => {
		assert.deepStrictEqual(new EventBus(log).dispatch(['trigger.message.created'], { guildId: GUILD }), []);
	});
	await t('emit() tells plugins, even when the guild has no automations', async () => {
		const client = fakeClient();
		const seen = [];
		client.plugins = { dispatch: (types, payload) => seen.push([types, payload.guildId]) };
		await lib('automations/dispatcher').emit(client, 'trigger.ticket.created', { guildId: GUILD });
		assert.deepStrictEqual(seen, [[['trigger.ticket.created'], GUILD]]);
		client.plugins = {
			dispatch: () => {
				throw new Error('plugin layer down');
			},
		};
		await lib('automations/dispatcher').emit(client, 'trigger.ticket.created', { guildId: GUILD }); // must not throw
	});

	/* ────────────────────────────────── storage ────────────────────────────────── */

	console.log('\nstorage\n');

	const store = (prisma, id = 'p-one') => new PluginStorage(() => prisma, id);

	await t('values round-trip per server and globally, including null and nested data', async () => {
		const prisma = fakePrisma();
		const s = store(prisma);
		const guild = s.scope(GUILD);
		const global = s.scope(null);
		await guild.set('a', { n: [1, 2, { x: null }] });
		await guild.set('nothing', null);
		await global.set('a', 'global');
		assert.deepStrictEqual(await guild.get('a'), { n: [1, 2, { x: null }] });
		assert.strictEqual(await guild.get('nothing'), null);
		assert.strictEqual(await guild.get('missing'), undefined);
		assert.strictEqual(await global.get('a'), 'global');
		assert.strictEqual(await s.scope(OTHER_GUILD).get('a'), undefined);
	});
	await t('plugins cannot read each other\'s data', async () => {
		const prisma = fakePrisma();
		await store(prisma, 'p-one').scope(GUILD).set('k', 1);
		assert.strictEqual(await store(prisma, 'p-two').scope(GUILD).get('k'), undefined);
		assert.strictEqual(await store(prisma, 'p-two').scope(GUILD).delete('k'), false);
		assert.strictEqual(await store(prisma, 'p-one').scope(GUILD).get('k'), 1);
	});
	await t('a stored value is a copy', async () => {
		const prisma = fakePrisma();
		const value = { a: 1 };
		const s = store(prisma).scope(GUILD);
		await s.set('k', value);
		value.a = 2;
		assert.deepStrictEqual(await s.get('k'), { a: 1 });
	});
	await t('keys: prefix, order, delete', async () => {
		const s = store(fakePrisma()).scope(GUILD);
		for (const k of ['b/2', 'a/1', 'b/1', 'c']) await s.set(k, 1);
		assert.deepStrictEqual(await s.keys('b/'), ['b/1', 'b/2']);
		assert.deepStrictEqual(await s.keys(), ['a/1', 'b/1', 'b/2', 'c']);
		assert.strictEqual(await s.delete('b/1'), true);
		assert.deepStrictEqual(await s.keys('b/'), ['b/2']);
	});
	await t('bad keys, bad values and bad servers are refused', async () => {
		const s = store(fakePrisma()).scope(GUILD);
		for (const key of ['', 'a b', 'x'.repeat(129), 5, null, 'a\n', 'caf\u00e9']) await rejects(() => s.set(key, 1), 'invalid_key');
		await rejects(() => s.set('k', undefined), 'invalid_value');
		await rejects(() => s.set('k', () => {}), 'invalid_value');
		const cyclic = {};
		cyclic.self = cyclic;
		await rejects(() => s.set('k', cyclic), 'invalid_value');
		await rejects(() => s.set('k', 'x'.repeat(constants.LIMITS.storageValueBytes + 1)), 'value_too_large');
		assert.throws(() => store(fakePrisma()).scope('abc'), e => e.code === 'invalid_guild');
		await rejects(() => s.keys('x'.repeat(200)), 'invalid_key');
	});
	await t('a scope holds a bounded number of keys; overwriting a key is not adding one', async () => {
		const prisma = fakePrisma();
		const s = store(prisma).scope(GUILD);
		const cap = constants.LIMITS.storageKeysPerScope;
		for (let i = 0; i < cap; i++) {
			prisma.pluginData.rows.set(`p-one|${GUILD}|k${i}`, {
				key: `k${i}`,
				pluginId: 'p-one',
				scope: GUILD,
				value: { v: 1 },
			});
		}
		await rejects(() => s.set('new', 1), 'storage_full');
		await s.set('k5', 2);
		assert.strictEqual(await s.get('k5'), 2);
		await store(prisma).scope(OTHER_GUILD).set('new', 1); // another scope has its own allowance
	});
	await t('a server the database has no row for is created on first write', async () => {
		const prisma = fakePrisma();
		const fresh = '888888888888888888';
		const s = store(prisma).scope(fresh);
		await s.set('k', 1);
		assert.ok(prisma.guilds.has(fresh));
		assert.strictEqual(await s.get('k'), 1);
		assert.strictEqual(prisma.pluginData.rows.get(`p-one|${fresh}|k`).guildId, fresh);
		await store(prisma).scope(null).set('g', 1);
		assert.strictEqual(prisma.pluginData.rows.get('p-one||g').guildId, null);
	});
	await t('another database error is not swallowed', async () => {
		const prisma = fakePrisma();
		prisma.pluginData.upsert = async () => {
			throw Object.assign(new Error('down'), { code: 'P1001' });
		};
		await rejects(() => store(prisma).scope(GUILD).set('k', 1), 'P1001');
	});

	/* ────────────────────────────────── facets ─────────────────────────────────── */

	console.log('\nfacets\n');

	const manifestFor = (permissions, hosts = []) => ({
		hosts,
		id: 'p-one',
		permissions,
	});

	await t('a facet exists only when its permission was granted', () => {
		const client = fakeClient();
		assert.deepStrictEqual(Object.keys(buildFacets({
			client,
			plugin: manifestFor([]),
		})), []);
		const all = buildFacets({
			client,
			plugin: manifestFor(['storage', 'tickets:read', 'discord:send', 'discord:roles', 'http'], ['a.example.com']),
		});
		assert.deepStrictEqual(Object.keys(all).sort(), ['discord', 'http', 'storage', 'tickets']);
		assert.deepStrictEqual(Object.keys(buildFacets({
			client,
			plugin: manifestFor(['discord:send']),
		}).discord), ['sendMessage']);
		assert.deepStrictEqual(Object.keys(buildFacets({
			client,
			plugin: manifestFor(['discord:roles']),
		}).discord).sort(), ['addRole', 'removeRole']);
	});
	await t('tickets.get reads one server\'s record and nothing from another', async () => {
		const f = buildFacets({
			client: fakeClient(),
			plugin: manifestFor(['tickets:read']),
		});
		assert.strictEqual((await f.tickets.get(GUILD, '444444444444444444')).number, 7);
		assert.strictEqual(await f.tickets.get(OTHER_GUILD, '444444444444444444'), null);
		await rejects(() => f.tickets.get(GUILD, 'x'), 'invalid_id');
		const row = await f.tickets.get(GUILD, '444444444444444444');
		assert.ok(Object.isFrozen(row));
	});
	await t('sendMessage stays in the server, strips mentions and caps the length', async () => {
		const client = fakeClient();
		const f = buildFacets({
			client,
			plugin: manifestFor(['discord:send']),
		});
		assert.deepStrictEqual(await f.discord.sendMessage(GUILD, CHANNEL, 'hi @everyone'), {
			id: '555555555555555555',
			ok: true,
		});
		assert.deepStrictEqual(client.posted[0].allowedMentions, { parse: [] });
		await f.discord.sendMessage(GUILD, CHANNEL, 'x'.repeat(5000));
		assert.strictEqual(client.posted[1].content.length, 2000);
		assert.deepStrictEqual(await f.discord.sendMessage(GUILD, '666666666666666666', 'hi'), {
			ok: false,
			reason: 'unknown_channel',
		});
		assert.deepStrictEqual(await f.discord.sendMessage(OTHER_GUILD, CHANNEL, 'hi'), {
			ok: false,
			reason: 'unknown_guild',
		});
		assert.deepStrictEqual(await f.discord.sendMessage(GUILD, CHANNEL, ''), {
			ok: false,
			reason: 'empty',
		});
		assert.strictEqual(client.posted.length, 2);
	});
	await t('http: only https, only the manifest\'s hosts, no redirects, bounded', async () => {
		const calls = [];
		const fetchImpl = async (url, init) => {
			calls.push({
				init,
				url: String(url),
			});
			const body = url.pathname === '/big' ? 'x'.repeat(constants.LIMITS.httpBytes + 1) : '{"ok":1}';
			return new Response(body, {
				headers: { 'x-a': 'b' },
				status: 200,
			});
		};
		const f = buildFacets({
			client: fakeClient(),
			fetchImpl,
			plugin: manifestFor(['http'], ['api.example.com']),
		});
		const res = await f.http.fetch('https://api.example.com/x');
		assert.deepStrictEqual({
			body: res.body,
			ok: res.ok,
			status: res.status,
			header: res.headers['x-a'],
		}, {
			body: '{"ok":1}',
			header: 'b',
			ok: true,
			status: 200,
		});
		assert.strictEqual(calls[0].init.redirect, 'manual');
		assert.ok(calls[0].init.signal, 'has a timeout');
		await rejects(() => f.http.fetch('http://api.example.com/x'), 'invalid_url');
		await rejects(() => f.http.fetch('https://user:pw@api.example.com/x'), 'invalid_url');
		await rejects(() => f.http.fetch('https://evil.example.com/x'), 'host_not_allowed');
		await rejects(() => f.http.fetch('https://api.example.com.evil.com/x'), 'host_not_allowed');
		await rejects(() => f.http.fetch('https://127.0.0.1/x'), 'host_not_allowed');
		await rejects(() => f.http.fetch('nonsense'), 'invalid_url');
		await rejects(() => f.http.fetch('https://api.example.com/x', { method: 'TRACE' }), 'invalid_method');
		await rejects(() => f.http.fetch('https://api.example.com/x', {
			body: {},
			method: 'POST',
		}), 'invalid_body');
		await rejects(() => f.http.fetch('https://api.example.com/big'), 'response_too_large');
		assert.strictEqual(calls.length, 2, 'refused requests are never sent');
	});
	await t('bind() fixes the server', async () => {
		const client = fakeClient();
		const facets = buildFacets({
			client,
			plugin: manifestFor(['storage', 'tickets:read', 'discord:send']),
		});
		const b = bind(facets, GUILD);
		await b.storage.set('k', 1);
		assert.strictEqual(await facets.storage.forGuild(GUILD).get('k'), 1);
		assert.strictEqual((await b.tickets.get('444444444444444444')).number, 7);
		assert.strictEqual((await b.discord.sendMessage(CHANNEL, 'x')).ok, true);
		assert.strictEqual((await bind(facets, OTHER_GUILD).tickets.get('444444444444444444')), null);
		assert.deepStrictEqual(Object.keys(bind({}, GUILD)), []);
	});

	/* ────────────────────────────────── lifecycle ──────────────────────────────── */

	console.log('\nlifecycle\n');

	const start = async (listed, folders) => {
		reset();
		const client = fakeClient();
		client.config.plugins = listed;
		client.plugins = new PluginManager(client, { dir: path.join(tmp, 'plugins') });
		void folders;
		await client.plugins.start();
		return client;
	};
	const status = (client, id) => client.plugins.list().find(p => p.id === id);

	await t('a listed plugin with its permissions granted activates and exposes its nodes', async () => {
		const id = plugin({ 'index.js': ECHO }, { manifest: { permissions: ['storage'] } });
		const client = await start({ [id]: { permissions: ['storage'] } });
		const s = status(client, id);
		assert.strictEqual(s.status, STATUS.active);
		assert.strictEqual(s.nodes.length, 3);
		assert.strictEqual(s.version, '1.0.0');
		assert.ok(nodeTypes[`action.plugin.${id}.echo`]);
	});
	await t('a folder that is not listed is reported and its code is never loaded', async () => {
		global.__dt_loaded = false;
		const id = plugin({ 'index.js': 'global.__dt_loaded = true; exports.activate = () => {};' });
		const client = await start({});
		assert.strictEqual(global.__dt_loaded, false);
		assert.strictEqual(status(client, id).status, STATUS.notEnabled);
	});
	await t('enabled: false keeps a plugin off without deleting its entry', async () => {
		global.__dt_loaded = false;
		const id = plugin({ 'index.js': 'global.__dt_loaded = true; exports.activate = () => {};' });
		const client = await start({ [id]: { enabled: false } });
		assert.strictEqual(global.__dt_loaded, false);
		assert.strictEqual(status(client, id).status, STATUS.notEnabled);
	});
	await t('an entry with no folder is reported missing', async () => {
		const client = await start({ ghost: {} });
		assert.strictEqual(status(client, 'ghost').status, STATUS.missing);
	});
	await t('a plugin asking for more than it was granted is refused before its code is loaded', async () => {
		global.__dt_loaded = false;
		const id = plugin({ 'index.js': 'global.__dt_loaded = true; exports.activate = () => {};' }, { manifest: { permissions: ['storage', 'tickets:read'] } });
		const client = await start({ [id]: { permissions: ['storage'] } });
		assert.strictEqual(global.__dt_loaded, false);
		const s = status(client, id);
		assert.strictEqual(s.status, STATUS.refused);
		assert.ok(/tickets:read/.test(s.reason));
	});
	await t('a plugin cannot widen its own grant: only the manifest list is offered', async () => {
		const id = plugin({ 'index.js': 'exports.activate = api => { global.__dt_api = api; };' }, { manifest: { permissions: ['storage'] } });
		await start({ [id]: { permissions: ['storage', 'http', 'tickets:read', 'discord:send'] } });
		const api = global.__dt_api;
		assert.ok(api.storage);
		assert.strictEqual(api.http, undefined);
		assert.strictEqual(api.tickets, undefined);
		assert.strictEqual(api.discord, undefined);
		assert.ok(Object.isFrozen(api));
		assert.throws(() => {
			'use strict';

			api.http = {};
		}, TypeError);
	});
	await t('a bad manifest, a missing entry file and a missing activate are each reported, and the others still load', async () => {
		const bad = plugin({ 'index.js': ECHO }, { manifest: { apiVersion: 9 } });
		const noMain = plugin({}, { manifest: { main: 'nope.js' } });
		const noActivate = plugin({ 'index.js': 'module.exports = {};' });
		const throwsOnLoad = plugin({ 'index.js': 'throw new Error("syntax-ish");' });
		const okId = plugin({ 'index.js': ECHO });
		const client = await start({
			[bad]: {},
			[noMain]: {},
			[noActivate]: {},
			[throwsOnLoad]: {},
			[okId]: {},
		});
		assert.strictEqual(status(client, bad).status, STATUS.refused);
		assert.strictEqual(status(client, noMain).status, STATUS.failed);
		assert.ok(/activate/.test(status(client, noActivate).reason));
		assert.ok(/syntax-ish/.test(status(client, throwsOnLoad).reason));
		assert.strictEqual(status(client, okId).status, STATUS.active);
	});
	await t('a plugin.json that is not JSON, or absent, is reported', async () => {
		const id = plugin({ 'index.js': ECHO });
		fs.writeFileSync(path.join(tmp, 'plugins', id, 'plugin.json'), '{nope');
		const absent = plugin({ 'index.js': ECHO });
		fs.rmSync(path.join(tmp, 'plugins', absent, 'plugin.json'));
		const client = await start({
			[absent]: {},
			[id]: {},
		});
		assert.ok(/not valid JSON/.test(status(client, id).reason));
		assert.ok(/not found/.test(status(client, absent).reason));
	});
	await t('an entry file that is a symlink out of the folder is refused', async () => {
		const outside = path.join(tmp, 'outside.js');
		fs.writeFileSync(outside, 'global.__dt_loaded = true; exports.activate = () => {};');
		const id = plugin({});
		fs.symlinkSync(outside, path.join(tmp, 'plugins', id, 'index.js'));
		global.__dt_loaded = false;
		const client = await start({ [id]: {} });
		assert.strictEqual(global.__dt_loaded, false);
		assert.strictEqual(status(client, id).status, STATUS.failed);
	});
	await t('activate that throws leaves nothing behind: nodes, subscriptions, cleanup all run', async () => {
		global.__dt_cleaned = 0;
		const id = plugin({
			'index.js': `exports.activate = api => {
				api.nodes.register({ name: 'ping', category: 'trigger', label: 'P' });
				api.on('ticket.created', () => {});
				api.onDeactivate(() => { global.__dt_cleaned++; });
				throw new Error('half way');
			};`,
		}, { manifest: { permissions: ['events:tickets'] } });
		const client = await start({ [id]: { permissions: ['events:tickets'] } });
		assert.strictEqual(status(client, id).status, STATUS.failed);
		assert.ok(/half way/.test(status(client, id).reason));
		assert.ok(!nodeTypes[`trigger.plugin.${id}.ping`]);
		assert.strictEqual(client.plugins.bus.subscribers.get('ticket.created')?.size ?? 0, 0);
		assert.strictEqual(global.__dt_cleaned, 1);
	});
	await t('an invalid node declaration inside activate fails the plugin, not the bot', async () => {
		const id = plugin({ 'index.js': 'exports.activate = api => { api.nodes.register({ name: \'X\' }); };' });
		const client = await start({ [id]: {} });
		assert.strictEqual(status(client, id).status, STATUS.failed);
		assert.ok(/invalid_node|Node/.test(status(client, id).reason));
	});
	await t('stop() deactivates in reverse order, runs cleanups, removes nodes and events', async () => {
		global.__dt_order = [];
		const mk = n => plugin({
			'index.js': `exports.activate = api => {
				api.nodes.register({ name: 'ping', category: 'trigger', label: 'P' });
				api.on('ticket.created', () => {});
				api.onDeactivate(() => global.__dt_order.push('cleanup-${n}'));
			};
			exports.deactivate = () => global.__dt_order.push('deactivate-${n}');`,
		}, { manifest: { permissions: ['events:tickets'] } });
		const a = mk('a');
		const b = mk('b');
		const client = await start({
			[a]: { permissions: ['events:tickets'] },
			[b]: { permissions: ['events:tickets'] },
		});
		await client.plugins.stop();
		assert.deepStrictEqual(global.__dt_order, ['deactivate-b', 'cleanup-b', 'deactivate-a', 'cleanup-a']);
		assert.strictEqual(status(client, a).status, STATUS.stopped);
		assert.ok(!nodeTypes[`trigger.plugin.${a}.ping`]);
		assert.strictEqual(client.plugins.bus.subscribers.get('ticket.created').size, 0);
		await client.plugins.stop(); // twice is fine
	});
	await t('a plugin whose deactivate throws does not stop the others stopping', async () => {
		global.__dt_order = [];
		const bad = plugin({ 'index.js': 'exports.activate = () => {}; exports.deactivate = () => { throw new Error("no"); };' });
		const fine = plugin({ 'index.js': 'exports.activate = () => {}; exports.deactivate = () => global.__dt_order.push("fine");' });
		const client = await start({
			[fine]: {},
			[bad]: {},
		});
		await client.plugins.stop();
		assert.deepStrictEqual(global.__dt_order, ['fine']);
		assert.strictEqual(status(client, bad).status, STATUS.stopped);
	});
	await t('config is handed over as frozen data, a copy of the operator\'s', async () => {
		const id = plugin({ 'index.js': 'exports.activate = api => { global.__dt_cfg = api.config; };' });
		const original = {
			units: 'metric',
			nested: { a: 1 },
		};
		await start({ [id]: { config: original } });
		assert.deepStrictEqual(global.__dt_cfg, original);
		assert.ok(Object.isFrozen(global.__dt_cfg) && Object.isFrozen(global.__dt_cfg.nested));
		assert.ok(!Object.isFrozen(original));
	});
	await t('api carries the plugin\'s identity and the process\'s role', async () => {
		const id = plugin({ 'index.js': 'exports.activate = api => { global.__dt_api = api; };' }, { manifest: { permissions: ['storage'] } });
		const client = fakeClient();
		client.config.plugins = { [id]: { permissions: ['storage'] } };
		client.shardConfig = {
			ids: [2, 3],
			primary: false,
		};
		client.plugins = new PluginManager(client, { dir: path.join(tmp, 'plugins') });
		await client.plugins.start();
		const api = global.__dt_api;
		assert.deepStrictEqual({
			id: api.plugin.id,
			v: api.apiVersion,
			primary: api.runtime.primary,
			ids: api.runtime.shardIds,
		}, {
			id,
			ids: [2, 3],
			primary: false,
			v: 1,
		});
		const plain = await start({ [id]: { permissions: ['storage'] } });
		void plain;
		assert.strictEqual(global.__dt_api.runtime.primary, true, 'unsharded, the one process is the primary');
		assert.strictEqual(global.__dt_api.runtime.shardIds, null);
	});
	await t('a plugin node\'s run sees its own server\'s storage and nothing it was not granted', async () => {
		const {
			client, id,
		} = await hosted({
			'index.js': `exports.activate = api => {
				api.nodes.register({ name: 'count', category: 'action', label: 'C', run: async (p, ctx) => {
					const n = ((await ctx.storage.get('n')) ?? 0) + 1;
					await ctx.storage.set('n', n);
					ctx.setVar('n', n);
					global.__dt_has = [typeof ctx.tickets, typeof ctx.http, typeof ctx.discord];
				} });
			};`,
		}, { permissions: ['storage'] });
		const g = graph([node('trigger.member.joined', {}, 't'), node(`action.plugin.${id}.count`, {}, 'a')], [edge('t', 'a')]);
		await runGraph(client, g, 't');
		await runGraph(client, g, 't');
		const { ctx } = await runGraph(client, g, 't');
		assert.strictEqual(ctx.vars[`${id.replace(/-/g, '_')}_n`], '3');
		await runGraph(client, g, 't', { guildId: OTHER_GUILD });
		assert.strictEqual(await client.plugins.plugins.get(id).facets.storage.forGuild(OTHER_GUILD).get('n'), 1);
		assert.deepStrictEqual(global.__dt_has, ['undefined', 'undefined', 'undefined']);
	});
	await t('list() carries no config values', async () => {
		const id = plugin({ 'index.js': ECHO });
		const client = await start({ [id]: { config: { apiKey: 'sentinel-value' } } });
		assert.ok(!JSON.stringify(client.plugins.list()).includes('sentinel-value'));
	});

	reset();
	fs.rmSync(tmp, {
		force: true,
		recursive: true,
	});
	console.log(`\n${pass} passed`);
})();

/**
 * Checks the layout template contract in `src/lib/layout-templates.js` and the
 * routes in `src/routes/api/admin/guilds/[guild]/templates`, against an
 * in-memory stand-in for Prisma:
 *
 *   - a layout, a container and a block can each be saved, and nothing else
 *   - content is checked with the editor's own rules, with paths into `content`
 *   - a template from one context is stored, and refused where it does not fit
 *   - applying mints new block ids every time and never stores anything
 *   - a name is unique per server, the scope is fixed, and a server has a limit
 *   - one server cannot read, change, apply or delete another server's template
 */
const assert = require('assert');
const path = require('path');
const lib = require(path.join(__dirname, '..', 'src', 'lib', 'layout-templates'));
const v2 = require(path.join(__dirname, '..', 'src', 'lib', 'components-v2'));

const routes = path.join(__dirname, '..', 'src', 'routes', 'api', 'admin', 'guilds', '[guild]', 'templates');
const list = require(path.join(routes, 'index.js'));
const one = require(path.join(routes, '[template].js'));
const apply = require(path.join(routes, '[template]', 'apply.js'));

let pass = 0;
const t = async (name, fn) => {
	try {
		await fn();
		pass++;
		console.log('  ok  ', name);
	} catch (e) {
		console.log('  FAIL', name, '\n       ', e.message);
		process.exitCode = 1;
	}
};

const text = (content = 'Hello') => ({
	content,
	id: 'text-1',
	type: 'text',
});
const container = (...blocks) => ({
	accentColour: null,
	blocks: blocks.length ? blocks : [text()],
	id: 'container-1',
	type: 'container',
});
const layout = (...blocks) => ({
	blocks: blocks.length ? blocks : [container()],
	version: v2.LAYOUT_VERSION,
});
const ticketButtons = categoryId => ({
	buttons: [{
		categoryId,
		emoji: null,
		kind: 'ticket',
		label: null,
		style: null,
	}],
	id: 'buttons-1',
	type: 'buttons',
});
const controls = () => ({
	id: 'controls-1',
	type: 'controls',
});

/** The few Prisma calls the routes make, over a Map. */
function makeClient({
	categories = [1, 2], automations = [],
} = {}) {
	const rows = new Map();
	let next = 1;
	const warnings = [];
	const prisma = {
		automation: {
			findMany: async () => automations.map(key => ({
				graph: {
					edges: [],
					nodes: [{
						id: 'n1',
						type: 'trigger.button.pressed',
					}],
				},
				key,
			})),
		},
		category: { findMany: async () => categories.map(id => ({ id })) },
		guild: { findUnique: async () => ({}) },
		layoutTemplate: {
			count: async ({ where }) => [...rows.values()].filter(r => r.guildId === where.guildId).length,
			create: async ({ data }) => {
				const guildId = data.guild.connect.id;
				if ([...rows.values()].some(r => r.guildId === guildId && r.name === data.name)) {
					throw Object.assign(new Error('unique'), { code: 'P2002' });
				}
				const {
					guild, ...rest
				} = data;
				const row = {
					createdAt: new Date(),
					guildId,
					id: next++,
					updatedAt: new Date(),
					...rest,
				};
				rows.set(row.id, row);
				return structuredClone(row);
			},
			delete: async ({ where }) => {
				const row = rows.get(where.id);
				rows.delete(where.id);
				return row;
			},
			findMany: async ({ where }) => [...rows.values()]
				.filter(r => r.guildId === where.guildId)
				.sort((a, b) => a.name.localeCompare(b.name))
				.map(r => structuredClone(r)),
			findUnique: async ({ where }) => (rows.has(where.id) ? structuredClone(rows.get(where.id)) : null),
			update: async ({
				where, data,
			}) => {
				const row = rows.get(where.id);
				if (data.name && [...rows.values()].some(r => r.guildId === row.guildId && r.name === data.name && r.id !== row.id)) {
					throw Object.assign(new Error('unique'), { code: 'P2002' });
				}
				Object.assign(row, data);
				return structuredClone(row);
			},
		},
	};
	return {
		client: {
			guilds: { cache: new Map() },
			log: {
				info: { settings: () => null },
				warn: m => warnings.push(m),
			},
			prisma,
		},
		rows,
		warnings,
	};
}

const fastify = {
	authenticate: 'authenticate',
	isAdmin: 'isAdmin',
};

/** Calls a route handler the way fastify does, returning `{status, body}`. */
async function call(route, client, {
	body, guild = 'g1', query = {}, template,
}) {
	let status = 200;
	let sent;
	const res = {
		code(n) {
			status = n;
			return this;
		},
		send(payload) {
			sent = payload;
			return payload;
		},
	};
	const req = {
		body,
		params: {
			guild,
			template,
		},
		query,
		routeOptions: { config: { client } },
		user: { id: '42' },
	};
	const returned = await route(fastify).handler(req, res);
	return {
		body: sent ?? returned,
		status,
	};
}

const create = (client, body, guild) => call(list.post, client, {
	body,
	guild,
});
const save = (name, scope, content) => ({
	content,
	name,
	scope,
});

(async () => {
	console.log('\nLayout templates\n');

	await t('every route is a plain method and the routes are guarded', () => {
		for (const [mod, verbs] of [[list, ['get', 'post']], [one, ['delete', 'get', 'patch']], [apply, ['get']]]) {
			assert.deepStrictEqual(Object.keys(mod).sort(), verbs);
			for (const verb of verbs) assert.deepStrictEqual(mod[verb](fastify).onRequest, ['authenticate', 'isAdmin']);
		}
	});

	await t('a layout, a container and a block can be saved', async () => {
		const { client } = makeClient();
		const a = await create(client, save('Whole', 'layout', layout()));
		const b = await create(client, save('Box', 'container', container()));
		const c = await create(client, save('Line', 'block', text()));
		assert.deepStrictEqual([a.status, b.status, c.status], [200, 200, 200]);
		assert.deepStrictEqual([a.body.scope, b.body.scope, c.body.scope], ['layout', 'container', 'block']);
		assert.strictEqual(a.body.createdById, '42');
		assert.strictEqual(a.body.guildId, 'g1');
	});

	await t('the name is trimmed, required and bounded', async () => {
		const { client } = makeClient();
		assert.strictEqual((await create(client, save('  Hi  ', 'block', text()))).body.name, 'Hi');
		for (const name of ['', '   ', undefined, 5, 'x'.repeat(lib.NAME_MAX + 1)]) {
			const r = await create(client, save(name, 'block', text()));
			assert.strictEqual(r.status, 400, String(name));
		}
	});

	await t('the description is optional and bounded', async () => {
		const { client } = makeClient();
		const ok = await create(client, {
			...save('A', 'block', text()),
			description: ' About ',
		});
		assert.strictEqual(ok.body.description, 'About');
		const none = await create(client, save('B', 'block', text()));
		assert.strictEqual(none.body.description, null);
		const long = await create(client, {
			...save('C', 'block', text()),
			description: 'x'.repeat(lib.DESCRIPTION_MAX + 1),
		});
		assert.strictEqual(long.status, 400);
		const wrong = await create(client, {
			...save('D', 'block', text()),
			description: 5,
		});
		assert.strictEqual(wrong.status, 400);
	});

	await t('an unknown scope, or content of the wrong shape for it, is refused', async () => {
		const { client } = makeClient();
		assert.strictEqual((await create(client, save('A', 'message', text()))).status, 400);
		assert.strictEqual((await create(client, save('A', 'container', text()))).body.code, 'invalid_content');
		assert.strictEqual((await create(client, save('A', 'block', container()))).body.code, 'invalid_content');
		assert.strictEqual((await create(client, save('A', 'block', null))).status, 400);
		assert.strictEqual((await create(client, save('A', 'block', [text()]))).status, 400);
		assert.strictEqual((await create(client, null)).status, 400);
	});

	await t('content is checked with the editor\'s rules and the path points into content', async () => {
		const { client } = makeClient();
		const empty = await create(client, save('A', 'block', {
			content: '  ',
			id: 'x',
			type: 'text',
		}));
		assert.strictEqual(empty.body.code, 'invalid_layout');
		assert.match(empty.body.errors[0].message, /^content\.content: /);

		const deep = await create(client, save('B', 'container', container({
			buttons: [{
				kind: 'link',
				label: 'Docs',
				url: 'nope',
			}],
			id: 'b',
			type: 'buttons',
		})));
		assert.match(deep.body.errors[0].message, /^content\.blocks\[0\]\.buttons\[0\]\.url: /);

		const whole = await create(client, save('C', 'layout', layout(container({
			content: '',
			id: 'x',
			type: 'text',
		}))));
		assert.match(whole.body.errors[0].message, /^content\.blocks\[0\]\.blocks\[0\]\.content: /);

		const nested = await create(client, save('D', 'layout', layout(container(container()))));
		assert.strictEqual(nested.body.errors[0].type, 'nested_container');
	});

	await t('a piece needs no ticket button, a whole layout is not held to the panel rule either', async () => {
		const { client } = makeClient();
		assert.strictEqual((await create(client, save('A', 'block', text()))).status, 200);
		assert.strictEqual((await create(client, save('B', 'layout', layout()))).status, 200);
	});

	await t('the size limits of a message apply to a stored layout', async () => {
		const { client } = makeClient();
		const big = layout(container(...Array.from({ length: 5 }, () => text('x'.repeat(1000)))));
		const r = await create(client, save('A', 'layout', big));
		assert.strictEqual(r.status, 400);
		assert.ok(r.body.errors.some(e => e.type === 'too_much_text'));
	});

	await t('a block from any context can be stored', async () => {
		const { client } = makeClient();
		for (const [i, block] of [controls(), {
			id: 'm',
			type: 'mentions',
		}, {
			id: 'a',
			type: 'answers',
		}, {
			categoryIds: null,
			id: 's',
			placeholder: null,
			type: 'select',
		}].entries()) {
			assert.strictEqual((await create(client, save(`T${i}`, 'block', block))).status, 200, block.type);
		}
	});

	await t('a ticket button must name a category of this server', async () => {
		const { client } = makeClient({ categories: [1] });
		assert.strictEqual((await create(client, save('A', 'block', ticketButtons(1)))).status, 200);
		const bad = await create(client, save('B', 'block', ticketButtons(9)));
		assert.strictEqual(bad.status, 400);
		assert.strictEqual(bad.body.errors[0].type, 'unknown_category');
	});

	await t('an automation button must name a button automation of this server', async () => {
		const { client } = makeClient({ automations: ['known'] });
		const block = {
			buttons: [{
				automationKey: 'nope',
				kind: 'automation',
				label: 'Go',
			}],
			id: 'b',
			type: 'buttons',
		};
		const r = await create(client, save('A', 'block', block));
		assert.strictEqual(r.status, 400);
		assert.ok(r.body.errors.some(e => e.type === 'unknown_automation'));
		block.buttons[0].automationKey = 'known';
		assert.strictEqual((await create(client, save('B', 'block', block))).status, 200);
	});

	await t('a button that continues an automation graph cannot be a template', async () => {
		const { client } = makeClient();
		const r = await create(client, save('A', 'block', {
			buttons: [{
				kind: 'automation',
				label: 'Go',
				nodeId: 'n1',
			}],
			id: 'b',
			type: 'buttons',
		}));
		assert.strictEqual(r.status, 400);
		assert.strictEqual(r.body.errors[0].type, 'not_allowed');
	});

	await t('a name is unique per server, and free in another', async () => {
		const { client } = makeClient();
		assert.strictEqual((await create(client, save('A', 'block', text()))).status, 200);
		const again = await create(client, save('A', 'container', container()));
		assert.strictEqual(again.status, 409);
		assert.strictEqual(again.body.code, 'name_taken');
		assert.strictEqual((await create(client, save('A', 'block', text()), 'g2')).status, 200);
	});

	await t('a server has a limit', async () => {
		const { client } = makeClient();
		for (let i = 0; i < lib.MAX_PER_GUILD; i++) {
			assert.strictEqual((await create(client, save(`T${i}`, 'block', text()))).status, 200);
		}
		const r = await create(client, save('One more', 'block', text()));
		assert.strictEqual(r.status, 400);
		assert.strictEqual(r.body.code, 'limit_reached');
		assert.strictEqual((await create(client, save('Other server', 'block', text()), 'g2')).status, 200);
	});

	await t('the list is this server\'s only, by name', async () => {
		const { client } = makeClient();
		await create(client, save('Zed', 'block', text()));
		await create(client, save('Alpha', 'block', text()));
		await create(client, save('Other', 'block', text()), 'g2');
		const r = await call(list.get, client, {});
		assert.deepStrictEqual(r.body.map(x => x.name), ['Alpha', 'Zed']);
		assert.strictEqual(r.body[0].problems, undefined);
	});

	await t('a kind on the list says which templates fit there', async () => {
		const { client } = makeClient();
		await create(client, save('Controls', 'block', controls()));
		await create(client, save('Plain', 'block', text()));
		const dm = (await call(list.get, client, { query: { kind: 'dm' } })).body;
		assert.strictEqual(dm.find(x => x.name === 'Plain').problems.length, 0);
		const refused = dm.find(x => x.name === 'Controls').problems;
		assert.strictEqual(refused[0].code, 'not_allowed');
		assert.match(refused[0].path, /^content/);
		const opening = (await call(list.get, client, { query: { kind: 'opening' } })).body;
		assert.ok(opening.every(x => x.problems.length === 0));
		assert.strictEqual((await call(list.get, client, { query: { kind: 'nope' } })).status, 400);
	});

	await t('a template reads back whole, and not across servers', async () => {
		const { client } = makeClient();
		const made = (await create(client, save('A', 'container', container()))).body;
		const r = await call(one.get, client, { template: String(made.id) });
		assert.deepStrictEqual(r.body.content, container());
		assert.strictEqual((await call(one.get, client, {
			guild: 'g2',
			template: String(made.id),
		})).status, 404);
		for (const id of ['0', '-1', 'x', '1.5', '999']) {
			assert.strictEqual((await call(one.get, client, { template: id })).status, 404, id);
		}
	});

	await t('a template can be renamed, described and its content replaced', async () => {
		const { client } = makeClient();
		const made = (await create(client, save('A', 'block', text()))).body;
		const r = await call(one.patch, client, {
			body: {
				content: text('Changed'),
				description: 'New',
				name: 'B',
			},
			template: String(made.id),
		});
		assert.strictEqual(r.status, 200);
		assert.deepStrictEqual([r.body.name, r.body.description, r.body.content.content], ['B', 'New', 'Changed']);
	});

	await t('a patch leaves what it does not name alone', async () => {
		const { client } = makeClient();
		const made = (await create(client, {
			...save('A', 'block', text()),
			description: 'Keep',
		})).body;
		const r = await call(one.patch, client, {
			body: { name: 'B' },
			template: String(made.id),
		});
		assert.deepStrictEqual([r.body.name, r.body.description, r.body.content.content], ['B', 'Keep', 'Hello']);
		const cleared = await call(one.patch, client, {
			body: { description: null },
			template: String(made.id),
		});
		assert.strictEqual(cleared.body.description, null);
	});

	await t('a patch cannot change the scope, the server, or the owner', async () => {
		const {
			client, rows,
		} = makeClient();
		const made = (await create(client, save('A', 'block', text()))).body;
		const scope = await call(one.patch, client, {
			body: { scope: 'container' },
			template: String(made.id),
		});
		assert.strictEqual(scope.body.code, 'scope_fixed');
		const same = await call(one.patch, client, {
			body: {
				guildId: 'g2',
				id: 99,
				scope: 'block',
			},
			template: String(made.id),
		});
		assert.strictEqual(same.status, 200);
		assert.strictEqual(rows.get(made.id).guildId, 'g1');
		assert.strictEqual(rows.get(made.id).id, made.id);
	});

	await t('a patch holds new content to the scope it was saved with', async () => {
		const { client } = makeClient();
		const made = (await create(client, save('A', 'container', container()))).body;
		const r = await call(one.patch, client, {
			body: { content: text() },
			template: String(made.id),
		});
		assert.strictEqual(r.body.code, 'invalid_content');
		const named = await call(one.patch, client, {
			body: { name: '' },
			template: String(made.id),
		});
		assert.strictEqual(named.body.code, 'name_required');
	});

	await t('renaming onto another template\'s name is a conflict', async () => {
		const { client } = makeClient();
		await create(client, save('A', 'block', text()));
		const b = (await create(client, save('B', 'block', text()))).body;
		const r = await call(one.patch, client, {
			body: { name: 'A' },
			template: String(b.id),
		});
		assert.strictEqual(r.status, 409);
	});

	await t('another server cannot change or delete a template', async () => {
		const {
			client, rows,
		} = makeClient();
		const made = (await create(client, save('A', 'block', text()))).body;
		const patched = await call(one.patch, client, {
			body: { name: 'Taken' },
			guild: 'g2',
			template: String(made.id),
		});
		assert.strictEqual(patched.status, 404);
		const deleted = await call(one.delete, client, {
			guild: 'g2',
			template: String(made.id),
		});
		assert.strictEqual(deleted.status, 404);
		assert.strictEqual(rows.get(made.id).name, 'A');
	});

	await t('a template can be deleted', async () => {
		const {
			client, rows,
		} = makeClient();
		const made = (await create(client, save('A', 'block', text()))).body;
		const r = await call(one.delete, client, { template: String(made.id) });
		assert.strictEqual(r.status, 200);
		assert.strictEqual(rows.size, 0);
		assert.strictEqual((await call(one.delete, client, { template: String(made.id) })).status, 404);
	});

	await t('a failed admin log never fails a write', async () => {
		const {
			client, warnings,
		} = makeClient();
		const r = await create(client, save('A', 'block', text()));
		assert.strictEqual(r.status, 200);
		await new Promise(resolve => setImmediate(resolve));
		assert.strictEqual(warnings.length, 1);
	});

	await t('applying a layout gives its blocks with new ids, every time', async () => {
		const {
			client, rows,
		} = makeClient();
		const source = layout(container(text(), text('Two')), container(text('Three')));
		const made = (await create(client, save('A', 'layout', source))).body;
		const first = (await call(apply.get, client, {
			query: { kind: 'message' },
			template: String(made.id),
		})).body;
		const second = (await call(apply.get, client, {
			query: { kind: 'message' },
			template: String(made.id),
		})).body;
		assert.strictEqual(first.scope, 'layout');
		assert.strictEqual(first.blocks.length, 2);

		const ids = r => r.blocks.flatMap(b => [b.id, ...b.blocks.map(x => x.id)]);
		const all = [...ids(first), ...ids(second)];
		assert.strictEqual(new Set(all).size, all.length, 'ids collide');
		for (const id of all) assert.ok(!['text-1', 'container-1'].includes(id));

		const strip = blocks => JSON.parse(JSON.stringify(blocks, (k, v) => (k === 'id' ? undefined : v)));
		assert.deepStrictEqual(strip(first.blocks), strip(source.blocks));
		assert.deepStrictEqual(rows.get(made.id).content, source, 'the stored content changed');
	});

	await t('applying a container or a block gives one block', async () => {
		const { client } = makeClient();
		const c = (await create(client, save('C', 'container', container()))).body;
		const b = (await create(client, save('B', 'block', text()))).body;
		const gotC = (await call(apply.get, client, {
			query: { kind: 'message' },
			template: String(c.id),
		})).body;
		const gotB = (await call(apply.get, client, {
			query: { kind: 'message' },
			template: String(b.id),
		})).body;
		assert.deepStrictEqual([gotC.scope, gotC.blocks.length, gotC.blocks[0].type], ['container', 1, 'container']);
		assert.deepStrictEqual([gotB.scope, gotB.blocks.length, gotB.blocks[0].type], ['block', 1, 'text']);
		assert.notStrictEqual(gotC.blocks[0].blocks[0].id, 'text-1');
	});

	await t('applying checks the target context, in its own words', async () => {
		const { client } = makeClient();
		const made = (await create(client, save('Controls', 'block', controls()))).body;
		const dm = await call(apply.get, client, {
			query: { kind: 'dm' },
			template: String(made.id),
		});
		assert.strictEqual(dm.status, 400);
		assert.strictEqual(dm.body.code, 'invalid_layout');
		assert.match(dm.body.errors[0].message, /not allowed in a dm message/);
		assert.strictEqual((await call(apply.get, client, {
			query: { kind: 'opening' },
			template: String(made.id),
		})).status, 200);

		const link = (await create(client, save('Buttons', 'block', ticketButtons(1)))).body;
		const inDm = await call(apply.get, client, {
			query: { kind: 'dm' },
			template: String(link.id),
		});
		assert.match(inDm.body.errors[0].message, /Only link buttons work in a DM/);
	});

	await t('a whole layout applied to a panel must still be a panel', async () => {
		const { client } = makeClient();
		const plain = (await create(client, save('Plain', 'layout', layout()))).body;
		const asPanel = await call(apply.get, client, {
			query: { kind: 'panel' },
			template: String(plain.id),
		});
		assert.strictEqual(asPanel.status, 400);
		assert.ok(asPanel.body.errors.some(e => e.type === 'no_entry_point'));
		assert.strictEqual((await call(apply.get, client, {
			query: { kind: 'message' },
			template: String(plain.id),
		})).status, 200);

		const piece = (await create(client, save('Piece', 'block', text()))).body;
		assert.strictEqual((await call(apply.get, client, {
			query: { kind: 'panel' },
			template: String(piece.id),
		})).status, 200, 'a piece is not held to the panel rule');
	});

	await t('apply needs a known kind and one of this server\'s templates', async () => {
		const { client } = makeClient();
		const made = (await create(client, save('A', 'block', text()))).body;
		for (const query of [{}, { kind: 'x' }]) {
			const r = await call(apply.get, client, {
				query,
				template: String(made.id),
			});
			assert.strictEqual(r.body.code, 'invalid_kind', JSON.stringify(query));
		}
		assert.strictEqual((await call(apply.get, client, {
			guild: 'g2',
			query: { kind: 'dm' },
			template: String(made.id),
		})).status, 404);
		assert.strictEqual((await call(apply.get, client, {
			query: { kind: 'dm' },
			template: 'x',
		})).status, 404);
	});

	await t('every context a layout can be authored in can be applied to', () => {
		assert.deepStrictEqual([...lib.APPLY_KINDS].sort(), Object.keys(v2.BLOCK_TYPES).sort());
		assert.ok(!lib.APPLY_KINDS.includes(v2.TEMPLATE_KIND));
	});

	await t('the stored kind is not a context the editor offers', () => {
		const r = lib.incompatibilities({
			content: text(),
			scope: 'block',
		}, 'template');
		assert.deepStrictEqual(r, []);
	});

	console.log(`\n${pass} passed`);
})();

/**
 * Checks `scripts/lib/dump.js`, the table list behind `db.dump` and
 * `db.restore`.
 *
 * Restore deletes every server and user and lets the cascades take the rest,
 * so a table the dump does not write is wiped, not skipped. The list is held
 * against both Prisma schemas: every model is in it, and every model comes
 * after the models it has a foreign key to. No database: the restore plan is
 * built against a fake client that records the queries.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Prisma } = require('@prisma/client');

const {
	MODELS, restorePlan,
} = require(path.join(__dirname, 'lib', 'dump'));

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

const lowerFirst = name => name[0].toLowerCase() + name.slice(1);

/** Each model's Prisma client name and the models it has a foreign key to. */
function readSchema(provider) {
	const text = fs.readFileSync(path.join(__dirname, '..', 'db', provider, 'schema.prisma'), 'utf8');
	const models = new Map();
	for (const [, name, body] of text.matchAll(/^model (\w+) \{\n([\s\S]*?)^\}/gm)) {
		const references = new Set();
		for (const [, type] of body.matchAll(/^\s+\w+\s+(\w+)\??\s+@relation\([^)]*fields:/gm)) {
			if (type !== name) references.add(lowerFirst(type));
		}
		models.set(lowerFirst(name), references);
	}
	return models;
}

/** A client whose calls return what they were asked to do. */
const fakePrisma = new Proxy({}, {
	get: (_, model) => ({
		createMany: args => ({
			args,
			model,
			op: 'createMany',
		}),
		deleteMany: () => ({
			model,
			op: 'deleteMany',
		}),
	}),
});

(async () => {
	for (const provider of ['postgresql', 'mysql']) {
		const schema = readSchema(provider);

		await t(`${provider}: the schema was read`, () => {
			assert.ok(schema.size >= 17, `only ${schema.size} models found`);
			assert.ok(schema.get('pluginData')?.has('guild'), 'pluginData -> guild not found');
		});

		await t(`${provider}: every model is dumped`, () => {
			const missing = [...schema.keys()].filter(model => !MODELS.includes(model));
			assert.deepStrictEqual(missing, []);
		});

		await t(`${provider}: nothing dumped is missing from the schema`, () => {
			const extra = MODELS.filter(model => !schema.has(model));
			assert.deepStrictEqual(extra, []);
		});

		await t(`${provider}: every model comes after what it references`, () => {
			const late = [];
			for (const [model, references] of schema) {
				for (const reference of references) {
					if (MODELS.indexOf(reference) > MODELS.indexOf(model)) late.push(`${model} -> ${reference}`);
				}
			}
			assert.deepStrictEqual(late, []);
		});
	}

	await t('restore deletes global plugin data, then servers and users', () => {
		const { deletes } = restorePlan(fakePrisma, []);
		assert.deepStrictEqual(deletes.map(query => query.model), ['pluginData', 'guild', 'user']);
	});

	await t('restore writes plugin data, automations and their runs back', () => {
		const pluginRows = [
			{
				guildId: '100000000000000001',
				key: 'count',
				pluginId: 'counter',
				scope: '100000000000000001',
				value: { v: 3 },
			},
			{
				guildId: null,
				key: 'seen',
				pluginId: 'counter',
				scope: '',
				value: { v: null },
			},
		];
		const plan = restorePlan(fakePrisma, [
			['automationRun', [{ automationId: 1 }]],
			['pluginData', pluginRows],
			['automation', [{ id: 1 }]],
			['guild', [{ id: '100000000000000001' }]],
		]);
		assert.deepStrictEqual(plan.models, ['guild', 'pluginData', 'automation', 'automationRun']);
		assert.deepStrictEqual(plan.inserts.map(query => query.model), plan.models);
		assert.deepStrictEqual(plan.inserts[1].args.data, pluginRows);
	});

	await t('restore keeps an old dump working, in list order', () => {
		const upstream = [
			['archivedMessage', []],
			['ticket', []],
			['user', []],
			['guild', []],
		];
		const plan = restorePlan(fakePrisma, upstream);
		assert.deepStrictEqual(plan.models, ['user', 'guild', 'ticket', 'archivedMessage']);
		assert.strictEqual(upstream[0][0], 'archivedMessage', 'the dump itself was reordered');
	});

	await t('restore refuses a table it does not know', () => {
		assert.throws(
			() => restorePlan(fakePrisma, [['guild', []], ['secrets', []]]),
			/does not know: secrets/,
		);
		assert.throws(() => restorePlan(fakePrisma, {}), /Not a dump/);
	});

	await t('restore strips backup links and stores inherited settings as SQL NULL', () => {
		const plan = restorePlan(fakePrisma, [
			['guild', [{
				id: '1',
				staffRoles: null,
			}]],
			['category', [
				{
					backupCategoryId: 2,
					id: 1,
					staffRoles: null,
				},
				{
					backupCategoryId: null,
					id: 2,
				},
			]],
		]);
		assert.deepStrictEqual(plan.backupLinks, [{
			backupCategoryId: 2,
			id: 1,
		}]);
		const [guilds, categories] = plan.inserts.map(query => query.args.data);
		assert.strictEqual(categories[0].backupCategoryId, null);
		assert.strictEqual(categories[0].staffRoles, Prisma.DbNull);
		assert.strictEqual(guilds[0].staffRoles, Prisma.DbNull);
	});

	console.log(`\n${pass} passed${process.exitCode ? ', some failed' : ''}`);
})();

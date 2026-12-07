/**
 * Checks `src/lib/plugins/archive.js`, a server's plugin data in a server
 * export and back.
 *
 * No database: the export reads from a fake `pluginData` table that pages like
 * Prisma's cursor, and the import runs `TicketManager#importGuildFromArchive`
 * on a real ZIP against a fake client that records its transactions. What is
 * under test is that every row of the server and only that server leaves,
 * sealed so the server's admins can neither read nor change it, that nothing
 * comes back in that a plugin could not have stored itself, and that a refused
 * archive is refused before the server's data is deleted.
 */
const archiver = require('archiver');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.ENCRYPTION_KEY ||= 'k'.repeat(48);
const {
	ENTRY, PluginRows, exportLines, open, seal, sealingKey,
} = require(path.join(__dirname, '..', 'src', 'lib', 'plugins', 'archive'));
const { LIMITS } = require(path.join(__dirname, '..', 'src', 'lib', 'plugins', 'constants'));
const TicketManager = require(path.join(__dirname, '..', 'src', 'lib', 'tickets', 'manager'));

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

const GUILD = '100000000000000001';
const OTHER = '100000000000000002';

/** Enough of `prisma.pluginData.findMany` for the export: where, orderBy, take, cursor, skip. */
function fakePrisma(rows) {
	const calls = [];
	const sorted = [...rows].sort((a, b) => a.pluginId.localeCompare(b.pluginId) || a.key.localeCompare(b.key));
	return {
		calls,
		pluginData: {
			async findMany({
				cursor, skip = 0, take, where,
			}) {
				calls.push({
					cursor,
					skip,
				});
				let matching = sorted.filter(row => row.guildId === where.guildId);
				if (cursor) {
					const at = matching.findIndex(row => row.pluginId === cursor.pluginId_scope_key.pluginId &&
						row.key === cursor.pluginId_scope_key.key && row.scope === cursor.pluginId_scope_key.scope);
					matching = matching.slice(at);
				}
				return matching.slice(skip, skip + take).map(row => ({
					key: row.key,
					pluginId: row.pluginId,
					scope: row.scope,
					value: row.value,
				}));
			},
		},
	};
}

const row = (guildId, pluginId, key, v) => ({
	guildId,
	key,
	pluginId,
	scope: guildId ?? '',
	value: { v },
});

const collect = async iterable => {
	const out = [];
	for await (const item of iterable) out.push(item);
	return out;
};

const line = (pluginId, key, value) => JSON.stringify({
	key,
	pluginId,
	value,
});

const KEY = sealingKey();
const OTHER_KEY = sealingKey('o'.repeat(48));

/** The sealed entry for these lines, as one buffer. */
const sealed = async (lines, key = KEY) => Buffer.concat(await collect(seal(key, lines)));

/** Opens an entry handed over in chunks of `size` bytes; the plaintext, or null. */
const opened = async (body, key = KEY, size = body.length || 1) => {
	const chunks = [];
	for (let i = 0; i < body.length; i += size) chunks.push(body.subarray(i, i + size));
	const plain = await open(key, chunks);
	return plain && Buffer.concat(await collect(plain)).toString();
};

(async () => {
	await t('the entry has a fixed name', () => assert.strictEqual(ENTRY, 'plugins.sealed'));

	await t('the key is derived from ENCRYPTION_KEY, and there is none without it', () => {
		assert.strictEqual(KEY.length, 32);
		assert.ok(!KEY.equals(Buffer.from(process.env.ENCRYPTION_KEY).subarray(0, 32)));
		assert.ok(sealingKey(process.env.ENCRYPTION_KEY).equals(KEY));
		assert.ok(!OTHER_KEY.equals(KEY));
		assert.strictEqual(sealingKey(''), null);
	});

	const text = line('counter', 'token', { v: 'secret-value' }) + '\n' + line('counter', 'quota', { v: 10 }) + '\n';

	await t('a sealed entry opens to what went in, however it is chunked', async () => {
		const body = await sealed([text.slice(0, 7), text.slice(7)]);
		for (const size of [1, 5, 16, 17, 33, body.length]) assert.strictEqual(await opened(body, KEY, size), text, `chunks of ${size}`);
	});

	await t('a sealed entry does not show what it holds, and differs every time', async () => {
		const body = await sealed([text]);
		assert.ok(!body.includes('secret-value') && !body.includes('counter'));
		assert.ok(!body.equals(await sealed([text])));
	});

	await t('an empty sealed entry opens to nothing', async () => {
		assert.strictEqual(await opened(await sealed([])), '');
	});

	await t('an entry sealed under another key, altered or cut short does not open', async () => {
		const body = await sealed([text]);
		assert.strictEqual(await opened(body, OTHER_KEY), null, 'another key');
		for (const at of [0, 4, 16, 30, body.length - 1]) {
			const altered = Buffer.from(body);
			altered[at] ^= 1;
			assert.strictEqual(await opened(altered), null, `byte ${at} flipped`);
		}
		for (const length of [0, 3, 16, 31, body.length - 1]) assert.strictEqual(await opened(body.subarray(0, length)), null, `cut to ${length}`);
		assert.strictEqual(await opened(Buffer.from(text)), null, 'plain lines');
	});

	await t('export writes this server\'s rows only, one line each', async () => {
		const prisma = fakePrisma([
			row(GUILD, 'counter', 'count', 3),
			row(GUILD, 'alpha', 'flag', null),
			row(OTHER, 'counter', 'count', 9),
			row(null, 'counter', 'global', 1),
		]);
		const lines = await collect(exportLines(prisma, GUILD));
		assert.deepStrictEqual(lines.map(text => JSON.parse(text)), [
			{
				key: 'flag',
				pluginId: 'alpha',
				value: { v: null },
			},
			{
				key: 'count',
				pluginId: 'counter',
				value: { v: 3 },
			},
		]);
		assert.ok(lines.every(text => text.endsWith('\n')));
	});

	await t('export pages through more rows than one batch', async () => {
		const rows = Array.from({ length: 1203 }, (_, i) => row(GUILD, 'counter', `k${String(i).padStart(5, '0')}`, i));
		const prisma = fakePrisma(rows);
		let beats = 0;
		const lines = await collect(exportLines(prisma, GUILD, () => beats++));
		assert.strictEqual(lines.length, 1203);
		assert.strictEqual(new Set(lines).size, 1203);
		assert.strictEqual(prisma.calls.length, 3);
		assert.strictEqual(beats, 3);
		assert.deepStrictEqual(prisma.calls[1].cursor.pluginId_scope_key.scope, GUILD);
	});

	await t('export of a server with no plugin data is empty', async () => {
		assert.deepStrictEqual(await collect(exportLines(fakePrisma([]), GUILD)), []);
	});

	await t('import round-trips what export wrote, into the importing server', async () => {
		const lines = await collect(exportLines(fakePrisma([
			row(OTHER, 'counter', 'count', 3),
			row(OTHER, 'counter', 'list', [1, { a: 'b' }]),
		]), OTHER));
		const rows = new PluginRows(GUILD);
		lines.forEach((text, i) => rows.add(text, i + 1));
		assert.deepStrictEqual(rows.rows, [
			{
				guildId: GUILD,
				key: 'count',
				pluginId: 'counter',
				scope: GUILD,
				value: { v: 3 },
			},
			{
				guildId: GUILD,
				key: 'list',
				pluginId: 'counter',
				scope: GUILD,
				value: { v: [1, { a: 'b' }] },
			},
		]);
	});

	await t('import skips blank lines', () => {
		const rows = new PluginRows(GUILD);
		rows.add('', 1);
		rows.add('   ', 2);
		assert.deepStrictEqual(rows.rows, []);
	});

	await t('import refuses a line naming its own server, scope or relation', () => {
		for (const extra of ['guildId', 'scope', 'guild', 'createdAt']) {
			const rows = new PluginRows(GUILD);
			assert.throws(
				() => rows.add(JSON.stringify({
					[extra]: OTHER,
					key: 'k',
					pluginId: 'counter',
					value: { v: 1 },
				}), 4),
				new RegExp(`line 4: unexpected field "${extra}"`),
			);
		}
	});

	await t('import refuses what a plugin could not have stored', () => {
		const bad = [
			['not json', 'not JSON'],
			['[]', 'not an object'],
			['null', 'not an object'],
			[line('Counter', 'k', { v: 1 }), 'invalid plugin id'],
			[line('x', 'k', { v: 1 }), 'invalid plugin id'],
			[line('counter', '', { v: 1 }), 'storage key'],
			[line('counter', 'a b', { v: 1 }), 'storage key'],
			[line('counter', 'k'.repeat(129), { v: 1 }), 'storage key'],
			[line('counter', 'k', 1), 'invalid value'],
			[line('counter', 'k', { w: 1 }), 'invalid value'],
			[line('counter', 'k', {
				v: 1,
				w: 2,
			}), 'invalid value'],
			[line('counter', 'k', [1]), 'invalid value'],
			[line('counter', 'k', { v: 'x'.repeat(LIMITS.storageValueBytes) }), 'bytes'],
		];
		for (const [text, reason] of bad) {
			const rows = new PluginRows(GUILD);
			assert.throws(() => rows.add(text, 1), new RegExp(reason), text.slice(0, 40));
		}
	});

	await t('import refuses a key twice', () => {
		const rows = new PluginRows(GUILD);
		rows.add(line('counter', 'k', { v: 1 }), 1);
		rows.add(line('other', 'k', { v: 1 }), 2);
		assert.throws(() => rows.add(line('counter', 'k', { v: 2 }), 3), /appears twice/);
	});

	await t('import holds a plugin to its keys per server', () => {
		const rows = new PluginRows(GUILD);
		for (let i = 0; i < LIMITS.storageKeysPerScope; i++) rows.add(line('counter', `k${i}`, { v: i }), i + 1);
		rows.add(line('other', 'k0', { v: 0 }), 0);
		assert.throws(() => rows.add(line('counter', 'one-more', { v: 0 }), 0), /more than/);
	});

	await t('import batches the rows for createMany', () => {
		const rows = new PluginRows(GUILD);
		for (let i = 0; i < 1001; i++) rows.add(line('counter', `k${i}`, { v: i }), i + 1);
		assert.deepStrictEqual(rows.batches().map(batch => batch.length), [500, 500, 1]);
	});

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-plugin-archive-'));
	let zips = 0;
	const zip = async entries => {
		const out = path.join(dir, `import-${zips++}.zip`);
		const archive = archiver('zip', { comment: '{}' });
		const done = new Promise((resolve, reject) => {
			const stream = fs.createWriteStream(out);
			stream.on('close', resolve);
			archive.on('error', reject);
			archive.pipe(stream);
		});
		for (const [name, body] of Object.entries(entries)) archive.append(body, { name });
		await archive.finalize();
		await done;
		return out;
	};

	/** Records each `$transaction` as the list of `[model, operation, args]` it was given. */
	const importClient = () => {
		const transactions = [];
		const warnings = [];
		const op = model => new Proxy({}, { get: (_, name) => args => [model, name, args] });
		const client = {
			keyv: { delete: () => { } },
			log: {
				info: () => { },
				success: () => { },
				warn: message => warnings.push(message),
			},
			prisma: new Proxy({
				$transaction: async queries => {
					transactions.push(queries);
					return queries.map(() => ({ id: 1 }));
				},
				ticket: { findMany: async () => [] },
			}, { get: (target, model) => target[model] ?? op(model) }),
		};
		return {
			client,
			transactions,
			warnings,
		};
	};
	const runImport = (client, file) => TicketManager.prototype.importGuildFromArchive.call({ client }, GUILD, file);
	const settings = JSON.stringify({
		categories: [],
		tags: [],
	});

	await t('import writes the plugin data in the transaction that replaces the server', async () => {
		const exported = await collect(exportLines(fakePrisma([
			row(OTHER, 'counter', 'count', 3),
		]), OTHER));
		const {
			client, transactions,
		} = importClient();
		await runImport(client, await zip({
			'plugins.sealed': await sealed(exported),
			'settings.json': settings,
		}));
		assert.deepStrictEqual(transactions[0].map(([model, name]) => `${model}.${name}`), [
			'guild.delete', 'guild.create', 'pluginData.createMany',
		]);
		assert.deepStrictEqual(transactions[0][2][2].data, [{
			guildId: GUILD,
			key: 'count',
			pluginId: 'counter',
			scope: GUILD,
			value: { v: 3 },
		}]);
	});

	await t('an archive from before plugins imports without plugin data', async () => {
		const {
			client, transactions,
		} = importClient();
		await runImport(client, await zip({ 'settings.json': settings }));
		assert.deepStrictEqual(transactions[0].map(([model, name]) => `${model}.${name}`), ['guild.delete', 'guild.create']);
	});

	await t('plugin data that does not open is left out of the import, with a warning', async () => {
		const exported = await collect(exportLines(fakePrisma([row(OTHER, 'counter', 'count', 3)]), OTHER));
		const body = await sealed(exported);
		const altered = Buffer.from(body);
		altered[body.length - 20] ^= 1;
		for (const entry of [await sealed(exported, OTHER_KEY), altered, Buffer.from(exported.join(''))]) {
			const {
				client, transactions, warnings,
			} = importClient();
			await runImport(client, await zip({
				'plugins.sealed': entry,
				'settings.json': settings,
			}));
			assert.deepStrictEqual(transactions[0].map(([model, name]) => `${model}.${name}`), ['guild.delete', 'guild.create']);
			assert.ok(warnings.some(message => /does not open/.test(message)), JSON.stringify(warnings));
		}
	});

	await t('refused plugin data fails the import before anything is deleted', async () => {
		const {
			client, transactions,
		} = importClient();
		await assert.rejects(runImport(client, await zip({
			'plugins.sealed': await sealed([JSON.stringify({
				guildId: OTHER,
				key: 'count',
				pluginId: 'counter',
				value: { v: 3 },
			}) + '\n']),
			'settings.json': settings,
		})), /line 1: unexpected field "guildId"/);
		assert.deepStrictEqual(transactions, []);
	});

	fs.rmSync(dir, {
		force: true,
		recursive: true,
	});
	console.log(`\n${pass} passed${process.exitCode ? ', some failed' : ''}`);
	// The discord.js and Prisma modules the manager pulls in keep handles open.
	setTimeout(() => process.exit(), 50);
})();

/**
 * Checks the blocklist (`src/lib/blocklist.js`).
 *
 * The blocklist used to be an array of IDs. What matters now: an entry blocks a
 * member by their own ID or any of their roles; one that has expired or been
 * lifted stops blocking without anything sweeping it; lifting keeps the row, so
 * the history says who was blocked, why, and who let them back; and the
 * settings page's old array form still round-trips.
 *
 * In-memory prisma that understands exactly the `where` shapes the library
 * writes (equality, `in`, `gt`, `OR`, `AND`), and a reversible codec stand-in.
 */
const assert = require('assert');
const path = require('path');

const B = require(path.join(__dirname, '..', 'src', 'lib', 'blocklist'));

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
const OTHER_GUILD = '100000000000000002';
const MEMBER = '300000000000000001';
const ROLE = '500000000000000001';
const OTHER_ROLE = '500000000000000002';
const STAFF = '400000000000000001';
const NOW = new Date('2026-06-01T12:00:00Z');
const later = ms => new Date(NOW.getTime() + ms);
const HOUR = 3600 * 1000;

function matches(row, where) {
	return Object.entries(where).every(([key, cond]) => {
		if (key === 'AND') return cond.every(c => matches(row, c));
		if (key === 'OR') return cond.some(c => matches(row, c));
		const value = row[key];
		if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
			if ('in' in cond) return cond.in.includes(value);
			if ('gt' in cond) return value instanceof Date && value.getTime() > cond.gt.getTime();
			throw new Error(`unsupported condition on ${key}`);
		}
		return cond instanceof Date ? value?.getTime() === cond.getTime() : value === cond;
	});
}

function fakeContext() {
	const rows = [];
	let nextId = 1;
	const pick = (list, { select }) => (select ? list.map(r => Object.fromEntries(Object.keys(select).map(k => [k, r[k]]))) : list);
	return {
		decrypt: s => s.replace(/^enc:/, ''),
		encrypt: s => `enc:${s}`,
		prisma: {
			blocklistEntry: {
				create: async ({ data }) => {
					const row = {
						addedById: null,
						createdAt: NOW,
						expiresAt: null,
						reason: null,
						removedAt: null,
						removedById: null,
						targetType: null,
						...data,
						id: nextId++,
					};
					rows.push(row);
					return row;
				},
				findFirst: async ({ where }) => rows.filter(r => matches(r, where)).sort((a, b) => b.id - a.id)[0] ?? null,
				findMany: async args => pick(rows.filter(r => matches(r, args.where)).sort((a, b) => b.id - a.id), args),
				findUnique: async ({ where }) => rows.find(r => r.id === where.id) ?? null,
				update: async ({
					data, where,
				}) => Object.assign(rows.find(r => r.id === where.id), data),
				updateMany: async ({
					data, where,
				}) => {
					const hit = rows.filter(r => matches(r, where));
					hit.forEach(r => Object.assign(r, data));
					return { count: hit.length };
				},
			},
		},
		rows,
	};
}

const block = (ctx, over = {}) => B.addEntry(ctx, {
	addedById: STAFF,
	guildId: GUILD,
	targetId: MEMBER,
	targetType: 'USER',
	...over,
}, NOW);

const blocked = (ctx, who = {}) => B.findBlock(ctx, {
	guildId: GUILD,
	roleIds: [],
	userId: MEMBER,
	...who,
}, NOW);

(async () => {
	console.log('\nBlocklist\n');

	await t('an entry records who, why and when, and the reason is stored encrypted', async () => {
		const ctx = fakeContext();
		const entry = await block(ctx, { reason: 'spam in #general' });
		assert.strictEqual(entry.addedById, STAFF);
		assert.strictEqual(entry.reason, 'spam in #general');
		assert.strictEqual(entry.createdAt.getTime(), NOW.getTime());
		assert.strictEqual(ctx.rows[0].reason, 'enc:spam in #general');
	});

	await t('a blocked member is found by their ID, a blocked role by any role they hold', async () => {
		const ctx = fakeContext();
		await block(ctx);
		await block(ctx, {
			targetId: ROLE,
			targetType: 'ROLE',
		});
		assert.ok(await blocked(ctx));
		assert.ok(await blocked(ctx, {
			roleIds: [OTHER_ROLE, ROLE],
			userId: '300000000000000009',
		}));
		assert.strictEqual(await blocked(ctx, {
			roleIds: [OTHER_ROLE],
			userId: '300000000000000009',
		}), null);
	});

	await t('a block is per guild', async () => {
		const ctx = fakeContext();
		await block(ctx);
		assert.strictEqual(await blocked(ctx, { guildId: OTHER_GUILD }), null);
	});

	await t('an entry with no type, as migrated from the old array, still blocks', async () => {
		const ctx = fakeContext();
		await block(ctx, {
			addedById: null,
			targetType: null,
		});
		assert.ok(await blocked(ctx));
	});

	await t('an expiry blocks until it passes, and nothing has to sweep it', async () => {
		const ctx = fakeContext();
		await block(ctx, { duration: '2h' });
		assert.ok(await B.findBlock(ctx, {
			guildId: GUILD,
			roleIds: [],
			userId: MEMBER,
		}, later(HOUR)));
		assert.strictEqual(await B.findBlock(ctx, {
			guildId: GUILD,
			roleIds: [],
			userId: MEMBER,
		}, later(3 * HOUR)), null);
	});

	await t('durations are parsed, and nonsense is refused', () => {
		assert.strictEqual(B.parseExpiry('7d', NOW).getTime(), NOW.getTime() + 7 * 24 * HOUR);
		assert.strictEqual(B.parseExpiry('', NOW), null);
		assert.strictEqual(B.parseExpiry(null, NOW), null);
		for (const bad of ['soon', '-5m', '0', '100y']) {
			assert.throws(() => B.parseExpiry(bad, NOW), /duration/i, bad);
		}
	});

	await t('an expiry in the past is refused', async () => {
		const ctx = fakeContext();
		await assert.rejects(block(ctx, { expiresAt: later(-HOUR) }), /future/);
		assert.strictEqual(ctx.rows.length, 0);
	});

	await t('blocking someone already blocked is a conflict, until the block lapses', async () => {
		const ctx = fakeContext();
		await block(ctx, { duration: '1h' });
		await assert.rejects(block(ctx), e => e.code === 'conflict');
		const again = await B.addEntry(ctx, {
			addedById: STAFF,
			guildId: GUILD,
			targetId: MEMBER,
		}, later(2 * HOUR));
		assert.ok(again.id);
	});

	await t('ids that are not snowflakes and over-long reasons are refused', async () => {
		const ctx = fakeContext();
		await assert.rejects(block(ctx, { targetId: 'everyone' }), /valid/);
		await assert.rejects(block(ctx, { reason: 'x'.repeat(B.MAX_REASON + 1) }), /at most/);
		await assert.rejects(block(ctx, { targetType: 'GUILD' }), /USER or ROLE/);
		assert.strictEqual(ctx.rows.length, 0);
	});

	await t('lifting a block keeps the row, who lifted it and when', async () => {
		const ctx = fakeContext();
		await block(ctx, { reason: 'spam' });
		const lifted = await B.removeTarget(ctx, {
			guildId: GUILD,
			removedById: '400000000000000002',
			targetId: MEMBER,
		}, later(HOUR));
		assert.strictEqual(lifted.length, 1);
		assert.strictEqual(await B.findBlock(ctx, {
			guildId: GUILD,
			roleIds: [],
			userId: MEMBER,
		}, later(HOUR)), null);
		assert.strictEqual(ctx.rows.length, 1);
		assert.strictEqual(ctx.rows[0].removedById, '400000000000000002');
		assert.strictEqual(ctx.rows[0].removedAt.getTime(), later(HOUR).getTime());
	});

	await t('lifting someone who is not blocked is not found', async () => {
		const ctx = fakeContext();
		await assert.rejects(
			B.removeTarget(ctx, {
				guildId: GUILD,
				removedById: STAFF,
				targetId: MEMBER,
			}, NOW),
			e => e.code === 'not_found',
		);
	});

	await t('an entry of another guild cannot be lifted by id', async () => {
		const ctx = fakeContext();
		const { id } = await block(ctx);
		await assert.rejects(
			B.removeEntry(ctx, {
				guildId: OTHER_GUILD,
				id,
				removedById: STAFF,
			}, NOW),
			e => e.code === 'not_found',
		);
		await B.removeEntry(ctx, {
			guildId: GUILD,
			id,
			removedById: STAFF,
		}, NOW);
		await assert.rejects(
			B.removeEntry(ctx, {
				guildId: GUILD,
				id,
				removedById: STAFF,
			}, NOW),
			e => e.code === 'conflict',
		);
	});

	await t('the list shows active entries; history adds lifted and expired ones, reasons decrypted', async () => {
		const ctx = fakeContext();
		await block(ctx, { reason: 'one' });
		await block(ctx, {
			duration: '1h',
			reason: 'two',
			targetId: ROLE,
			targetType: 'ROLE',
		});
		await B.removeTarget(ctx, {
			guildId: GUILD,
			removedById: STAFF,
			targetId: MEMBER,
		}, NOW);
		const active = await B.listEntries(ctx, { guildId: GUILD }, later(30 * 60 * 1000));
		assert.deepStrictEqual(active.map(e => e.reason), ['two']);
		const later2 = later(2 * HOUR);
		assert.strictEqual((await B.listEntries(ctx, { guildId: GUILD }, later2)).length, 0);
		const history = await B.listEntries(ctx, {
			guildId: GUILD,
			history: true,
		}, later2);
		assert.deepStrictEqual(history.map(e => [e.reason, e.active]), [['two', false], ['one', false]]);
	});

	await t('the settings page array: ids are added and removed, members left alone', async () => {
		const ctx = fakeContext();
		await block(ctx);
		await block(ctx, {
			targetId: ROLE,
			targetType: 'ROLE',
		});
		assert.deepStrictEqual(await B.activeRoleIds(ctx, GUILD, NOW), [ROLE]);
		await B.syncRoleIds(ctx, {
			actorId: STAFF,
			guildId: GUILD,
			ids: [OTHER_ROLE],
		}, NOW);
		assert.deepStrictEqual(await B.activeRoleIds(ctx, GUILD, NOW), [OTHER_ROLE]);
		assert.ok(await blocked(ctx), 'the member entry survives a role sync');
		const lifted = ctx.rows.find(r => r.targetId === ROLE);
		assert.strictEqual(lifted.removedById, STAFF);
		await assert.rejects(
			B.syncRoleIds(ctx, {
				actorId: STAFF,
				guildId: GUILD,
				ids: ['nope'],
			}, NOW),
			/array of role/,
		);
	});

	await t('saving the array unchanged writes nothing', async () => {
		const ctx = fakeContext();
		await block(ctx, {
			targetId: ROLE,
			targetType: 'ROLE',
		});
		const before = ctx.rows.length;
		await B.syncRoleIds(ctx, {
			actorId: STAFF,
			guildId: GUILD,
			ids: [ROLE],
		}, NOW);
		assert.strictEqual(ctx.rows.length, before);
		assert.strictEqual(ctx.rows[0].removedAt, null);
	});

	console.log(`\n${pass} passed\n`);
})();

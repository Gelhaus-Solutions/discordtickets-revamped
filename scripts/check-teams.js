/**
 * Checks named support teams (`src/lib/teams.js`) and how they reach a category.
 *
 * The claim the migration rests on: a category with no team resolves exactly as
 * it did before, and a team only ever *adds* staff roles. Beyond that, request
 * bodies are whitelisted, one guild cannot reach another's teams or categories,
 * and the per-team statistics count a ticket for the team of its category.
 *
 * `inheritance.js` needs `@prisma/client` for `Prisma.DbNull`, so this suite
 * runs where the dependencies are installed, like check-inheritance.
 */
const assert = require('assert');
const path = require('path');

const root = path.join(__dirname, '..');
const T = require(path.join(root, 'src', 'lib', 'teams'));
const { resolveCategory } = require(path.join(root, 'src', 'lib', 'settings', 'inheritance'));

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
const R1 = '500000000000000001';
const R2 = '500000000000000002';
const R3 = '500000000000000003';

function fakeContext() {
	const teams = [];
	const categories = [{
		guildId: GUILD,
		id: 1,
		teamId: null,
	}, {
		guildId: OTHER_GUILD,
		id: 2,
		teamId: null,
	}];
	let nextId = 1;
	return {
		categories,
		prisma: {
			category: {
				findMany: async ({ where }) => categories.filter(c => c.teamId === where.teamId),
				findUnique: async ({ where }) => categories.find(c => c.id === where.id) ?? null,
				update: async ({
					data, where,
				}) => Object.assign(categories.find(c => c.id === where.id), data),
			},
			team: {
				create: async ({ data }) => {
					if (teams.some(x => x.guildId === data.guildId && x.name === data.name)) {
						throw Object.assign(new Error('unique'), { code: 'P2002' });
					}
					const row = {
						description: null,
						...data,
						id: nextId++,
					};
					teams.push(row);
					return row;
				},
				delete: async ({ where }) => {
					teams.splice(teams.findIndex(x => x.id === where.id), 1);
					categories.filter(c => c.teamId === where.id).forEach(c => (c.teamId = null));
				},
				findUnique: async ({ where }) => teams.find(x => x.id === where.id) ?? null,
				update: async ({
					data, where,
				}) => Object.assign(teams.find(x => x.id === where.id), data),
			},
		},
		teams,
	};
}

(async () => {
	console.log('\nNamed teams\n');

	await t('a category with no team resolves exactly as it did before', () => {
		const category = {
			id: 1,
			staffRoles: [R1],
		};
		assert.deepStrictEqual(resolveCategory(category, {}).staffRoles, [R1]);
		assert.deepStrictEqual(resolveCategory({
			...category,
			team: null,
		}, {}).staffRoles, [R1]);
	});

	await t('a team adds its roles after the category\'s own, without repeats', () => {
		const resolved = resolveCategory({
			id: 1,
			staffRoles: [R1, R2],
			team: { roleIds: [R2, R3] },
		}, {});
		assert.deepStrictEqual(resolved.staffRoles, [R1, R2, R3]);
	});

	await t('a team is added to the inherited server default too', () => {
		const resolved = resolveCategory({
			id: 1,
			staffRoles: null,
			team: { roleIds: [R3] },
		}, { staffRoles: [R1] });
		assert.deepStrictEqual(resolved.staffRoles, [R1, R3]);
	});

	await t('a category that deliberately has no staff roles still gets its team', () => {
		const resolved = resolveCategory({
			id: 1,
			staffRoles: [],
			team: { roleIds: [R3] },
		}, { staffRoles: [R1] });
		assert.deepStrictEqual(resolved.staffRoles, [R3]);
	});

	await t('resolving does not change the stored row', () => {
		const stored = {
			id: 1,
			staffRoles: [R1],
			team: { roleIds: [R2] },
		};
		const snapshot = JSON.stringify(stored);
		resolveCategory(stored, {});
		assert.strictEqual(JSON.stringify(stored), snapshot);
	});

	await t('withTeamRoles copes with junk', () => {
		assert.deepStrictEqual(T.withTeamRoles(null, null), []);
		assert.deepStrictEqual(T.withTeamRoles([R1], { roleIds: 'x' }), [R1]);
		assert.deepStrictEqual(T.withTeamRoles(undefined, { roleIds: [R2] }), [R2]);
	});

	await t('a body is whitelisted: only name, description and roleIds get through', () => {
		const data = T.validateTeamBody({
			guildId: OTHER_GUILD,
			id: 99,
			name: '  Billing ',
			roleIds: [R1, R1, R2],
		});
		assert.deepStrictEqual(data, {
			name: 'Billing',
			roleIds: [R1, R2],
		});
	});

	await t('a team needs a name and at least one valid role', () => {
		assert.throws(() => T.validateTeamBody({ roleIds: [R1] }), /name/);
		assert.throws(() => T.validateTeamBody({
			name: 'x'.repeat(T.MAX_NAME + 1),
			roleIds: [R1],
		}), /name/);
		assert.throws(() => T.validateTeamBody({ name: 'A' }), /roleIds/);
		assert.throws(() => T.validateTeamBody({
			name: 'A',
			roleIds: [],
		}), /at least one/);
		assert.throws(() => T.validateTeamBody({
			name: 'A',
			roleIds: ['everyone'],
		}), /roleIds/);
		assert.throws(() => T.validateTeamBody({
			name: 'A',
			roleIds: Array.from({ length: T.MAX_ROLES + 1 }, (_, i) => `5000000000000001${String(i).padStart(2, '0')}`),
		}), /at most/);
		assert.throws(() => T.validateTeamBody(null), /object/);
	});

	await t('a partial body only validates what it carries', () => {
		assert.deepStrictEqual(T.validateTeamBody({ description: '  front line ' }, { partial: true }), { description: 'front line' });
		assert.deepStrictEqual(T.validateTeamBody({ description: null }, { partial: true }), { description: null });
		assert.throws(() => T.validateTeamBody({ name: '' }, { partial: true }), /name/);
		assert.throws(() => T.validateTeamBody({ roleIds: [] }, { partial: true }), /at least one/);
	});

	await t('team names are unique within a guild', async () => {
		const ctx = fakeContext();
		await T.createTeam(ctx, GUILD, {
			name: 'Billing',
			roleIds: [R1],
		});
		await assert.rejects(
			T.createTeam(ctx, GUILD, {
				name: 'Billing',
				roleIds: [R2],
			}),
			e => e.code === 'conflict',
		);
		await T.createTeam(ctx, OTHER_GUILD, {
			name: 'Billing',
			roleIds: [R2],
		});
	});

	await t('a team of another guild is not found, for reads, edits and deletes', async () => {
		const ctx = fakeContext();
		const team = await T.createTeam(ctx, GUILD, {
			name: 'Billing',
			roleIds: [R1],
		});
		await assert.rejects(T.requireTeam(ctx, OTHER_GUILD, team.id), e => e.code === 'not_found');
		await assert.rejects(T.updateTeam(ctx, OTHER_GUILD, team.id, { name: 'x' }), e => e.code === 'not_found');
		await assert.rejects(T.deleteTeam(ctx, OTHER_GUILD, team.id), e => e.code === 'not_found');
		await assert.rejects(T.requireTeam(ctx, GUILD, 'abc'), e => e.code === 'not_found');
		assert.strictEqual(ctx.teams.length, 1);
	});

	await t('an edit returns what changed, and cannot move the team to another guild', async () => {
		const ctx = fakeContext();
		const team = await T.createTeam(ctx, GUILD, {
			name: 'Billing',
			roleIds: [R1],
		});
		const {
			original, updated,
		} = await T.updateTeam(ctx, GUILD, team.id, {
			guildId: OTHER_GUILD,
			roleIds: [R1, R2],
		});
		assert.deepStrictEqual(updated.roleIds, [R1, R2]);
		assert.strictEqual(updated.guildId, GUILD);
		assert.strictEqual(original.name, 'Billing');
	});

	await t('assigning a team: same guild only, and null clears it', async () => {
		const ctx = fakeContext();
		const team = await T.createTeam(ctx, GUILD, {
			name: 'Billing',
			roleIds: [R1],
		});
		await assert.rejects(T.assignTeam(ctx, GUILD, 2, team.id), e => e.code === 'not_found');
		const otherTeam = await T.createTeam(ctx, OTHER_GUILD, {
			name: 'Other',
			roleIds: [R1],
		});
		await assert.rejects(T.assignTeam(ctx, GUILD, 1, otherTeam.id), e => e.code === 'not_found');
		assert.strictEqual((await T.assignTeam(ctx, GUILD, 1, team.id)).teamId, team.id);
		assert.strictEqual((await T.assignTeam(ctx, GUILD, 1, null)).teamId, null);
	});

	await t('deleting a team detaches its categories and says which to refresh', async () => {
		const ctx = fakeContext();
		const team = await T.createTeam(ctx, GUILD, {
			name: 'Billing',
			roleIds: [R1],
		});
		await T.assignTeam(ctx, GUILD, 1, team.id);
		const {
			categoryIds, team: removed,
		} = await T.deleteTeam(ctx, GUILD, team.id);
		assert.deepStrictEqual(categoryIds, [1]);
		assert.strictEqual(removed.name, 'Billing');
		assert.strictEqual(ctx.categories[0].teamId, null);
		assert.strictEqual(ctx.teams.length, 0);
	});

	await t('statistics count a ticket for the team of its category', () => {
		const at = s => new Date(`2026-01-01T${s}Z`);
		const tickets = [
			{
				categoryId: 1,
				closedAt: at('02:00:00'),
				createdAt: at('00:00:00'),
				feedback: { rating: 4 },
				firstResponseAt: at('00:10:00'),
				open: false,
			},
			{
				categoryId: 2,
				closedAt: at('01:00:00'),
				createdAt: at('00:00:00'),
				feedback: { rating: 5 },
				firstResponseAt: at('00:30:00'),
				open: false,
			},
			{
				categoryId: 1,
				createdAt: at('00:00:00'),
				open: true,
			},
			{
				categoryId: 3,
				createdAt: at('00:00:00'),
				open: true,
			},
		];
		const rows = T.teamBreakdown(tickets, new Map([[1, 10], [2, 10], [3, 11]].filter(([c]) => c !== 3)), [
			{
				id: 10,
				name: 'Billing',
			},
			{
				id: 11,
				name: 'Empty',
			},
		]);
		const billing = rows.find(r => r.id === 10);
		assert.strictEqual(billing.total, 3);
		assert.strictEqual(billing.open, 1);
		assert.strictEqual(billing.closed, 2);
		assert.strictEqual(billing.avgResponseTime, 20 * 60 * 1000);
		assert.strictEqual(billing.avgResolutionTime, 90 * 60 * 1000);
		assert.strictEqual(billing.avgRating, 4.5);
		const empty = rows.find(r => r.id === 11);
		assert.deepStrictEqual([empty.total, empty.avgResponseTime, empty.avgRating], [0, null, null]);
		assert.ok(!('ratings' in billing) && !('response' in billing));
	});

	console.log(`\n${pass} passed\n`);
})();

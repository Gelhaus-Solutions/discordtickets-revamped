/**
 * Checks per-role dashboard permissions: `src/lib/permissions.js` (the rules),
 * `src/lib/access.js` (the gate every dashboard hook goes through) and
 * `getPermissions` in `src/lib/users.js`, plus a scan that every dashboard API
 * route is behind the hook it should be.
 *
 * What the rules exist to protect:
 *  - nothing is taken away: a guild that never sets the map behaves as before
 *  - managers can never lock themselves out, whatever the map says
 *  - a role grants only what it lists
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PermissionsBitField } = require('discord.js');

const root = path.join(__dirname, '..');
const P = require(path.join(root, 'src', 'lib', 'permissions'));
const { createPermissionGate } = require(path.join(root, 'src', 'lib', 'access'));
const users = require(path.join(root, 'src', 'lib', 'users'));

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

const ROLE_A = '100000000000000001';
const ROLE_B = '100000000000000002';
const sorted = set => [...set].sort();

(async () => {
	console.log('\nRules\n');

	await t('an unconfigured guild gives members nothing and staff only the staff dashboard', () => {
		assert.deepStrictEqual(sorted(P.resolvePermissions({
			level: 0,
			roleIds: [ROLE_A],
			rolePermissions: null,
		})), []);
		assert.deepStrictEqual(sorted(P.resolvePermissions({
			level: 1,
			roleIds: [ROLE_A],
			rolePermissions: null,
		})), ['staff']);
		assert.deepStrictEqual(sorted(P.resolvePermissions({
			level: 1,
			roleIds: [],
			rolePermissions: {},
		})), ['staff']);
	});

	await t('owner, manager and operator hold everything and the map cannot reduce it', () => {
		for (const level of [2, 3, 4]) {
			assert.deepStrictEqual(
				sorted(P.resolvePermissions({
					level,
					roleIds: [ROLE_A],
					rolePermissions: { [ROLE_A]: [] },
				})),
				[...P.PERMISSIONS].sort(),
			);
		}
	});

	await t('not a member holds nothing, even with a matching role', () => {
		assert.strictEqual(P.resolvePermissions({
			level: -1,
			roleIds: [ROLE_A],
			rolePermissions: { [ROLE_A]: ['settings'] },
		}).size, 0);
	});

	await t('a role grants exactly what it lists, to a member without a staff role', () => {
		const rolePermissions = {
			[ROLE_A]: ['feedback'],
			[ROLE_B]: ['settings', 'staff'],
		};
		assert.deepStrictEqual(sorted(P.resolvePermissions({
			level: 0,
			roleIds: [ROLE_A],
			rolePermissions,
		})), ['feedback']);
		assert.deepStrictEqual(sorted(P.resolvePermissions({
			level: 0,
			roleIds: [ROLE_B],
			rolePermissions,
		})), ['settings', 'staff']);
		assert.deepStrictEqual(sorted(P.resolvePermissions({
			level: 0,
			roleIds: [ROLE_A, ROLE_B],
			rolePermissions,
		})), ['feedback', 'settings', 'staff']);
		assert.deepStrictEqual(sorted(P.resolvePermissions({
			level: 0,
			roleIds: ['100000000000000009'],
			rolePermissions,
		})), []);
	});

	await t('grants add to the staff baseline and never replace it', () => {
		assert.deepStrictEqual(
			sorted(P.resolvePermissions({
				level: 1,
				roleIds: [ROLE_A],
				rolePermissions: { [ROLE_A]: ['feedback'] },
			})),
			['feedback', 'staff'],
		);
	});

	await t('a malformed stored map grants nothing instead of throwing', () => {
		for (const bad of [[], 'x', 5, { nope: ['staff'] }, { [ROLE_A]: 'staff' }, { [ROLE_A]: ['root'] }]) {
			assert.deepStrictEqual(sorted(P.resolvePermissions({
				level: 0,
				roleIds: [ROLE_A],
				rolePermissions: bad,
			})), [], JSON.stringify(bad));
		}
	});

	console.log('\nValidation\n');

	await t('null and empty roles normalise to an empty map; lists are sorted and deduplicated', () => {
		assert.deepStrictEqual(P.validateRolePermissions(null), {});
		assert.deepStrictEqual(P.validateRolePermissions({ [ROLE_A]: [] }), {});
		assert.deepStrictEqual(P.validateRolePermissions({ [ROLE_A]: ['staff', 'feedback', 'staff'] }), { [ROLE_A]: ['feedback', 'staff'] });
	});

	await t('anything but an object of role IDs to known permissions is refused', () => {
		for (const bad of [[], 'x', 5, true, { nope: ['staff'] }, { [ROLE_A]: 'staff' }, { [ROLE_A]: [1] }, { [ROLE_A]: ['root'] }, { [ROLE_A]: null }]) {
			assert.throws(() => P.validateRolePermissions(bad), Error, JSON.stringify(bad));
		}
	});

	await t('sameRolePermissions ignores order, duplicates, empty roles and null', () => {
		assert.ok(P.sameRolePermissions(null, {}));
		assert.ok(P.sameRolePermissions(undefined, { [ROLE_A]: [] }));
		assert.ok(P.sameRolePermissions({
			[ROLE_A]: ['staff', 'feedback'],
			[ROLE_B]: ['staff'],
		}, {
			[ROLE_B]: ['staff'],
			[ROLE_A]: ['feedback', 'staff', 'staff'],
		}));
		assert.ok(!P.sameRolePermissions({ [ROLE_A]: ['staff'] }, { [ROLE_A]: ['staff', 'settings'] }));
		assert.ok(!P.sameRolePermissions({ [ROLE_A]: ['staff'] }, null));
	});

	await t('only a manager may change the map; an unchanged map is no change and nobody is refused for sending it back', () => {
		const stored = { [ROLE_A]: ['feedback'] };
		assert.deepStrictEqual(P.planRolePermissionsChange({
			level: 1,
			requested: { [ROLE_A]: ['feedback', 'feedback'] },
			stored,
		}), { changed: false });
		assert.deepStrictEqual(P.planRolePermissionsChange({
			level: 0,
			requested: null,
			stored: null,
		}), { changed: false });
		const grant = P.planRolePermissionsChange({
			level: 1,
			requested: { [ROLE_A]: ['settings'] },
			stored,
		});
		assert.strictEqual(grant.forbidden, true);
		const manager = P.planRolePermissionsChange({
			level: 2,
			requested: { [ROLE_A]: ['settings'] },
			stored,
		});
		assert.deepStrictEqual(manager, {
			changed: true,
			forbidden: false,
			value: { [ROLE_A]: ['settings'] },
		});
	});

	await t('clearing every grant stores NULL, and a grant by a role-holder of `settings` is refused', () => {
		const cleared = P.planRolePermissionsChange({
			level: 3,
			requested: {},
			stored: { [ROLE_A]: ['staff'] },
		});
		assert.deepStrictEqual(cleared, {
			changed: true,
			forbidden: false,
			value: null,
		});
		assert.strictEqual(P.planRolePermissionsChange({
			level: 0,
			requested: {},
			stored: { [ROLE_A]: ['staff'] },
		}).forbidden, true);
		assert.throws(() => P.planRolePermissionsChange({
			level: 2,
			requested: { [ROLE_A]: ['root'] },
			stored: null,
		}), Error);
	});

	console.log('\nGate\n');

	const reply = () => {
		const r = {
			sent: null,
			code(status) {
				r.status = status;
				return r;
			},
			redirect(url, status) {
				r.redirected = [url, status];
				return r;
			},
			send(body) {
				r.sent = body;
				return r;
			},
		};
		return r;
	};

	const gateFor = ({
		banned = false, guildExists = true, member = { id: 'm' }, permissions = new Set(), superId = 'op', browser = false,
	} = {}) => createPermissionGate({
		client: {
			banned_guilds: new Set(banned ? ['g'] : []),
			guilds: { cache: { get: id => (guildExists && id === 'g' ? { id: 'g' } : undefined) } },
		},
		fetchRequesterMember: async () => member,
		getPermissions: async () => permissions,
		isBrowserNavigation: () => browser,
		isServiceToken: user => user?.service === true && user.id === superId,
		redirectToLogin: (req, res, role) => res.redirect(`/auth/login?role=${role}`, 302),
	});

	const run = async (gate, permission, elevated, user = { scopes: ['applications.commands.permissions.update'] }) => {
		const res = reply();
		await gate({
			params: { guild: 'g' },
			user,
		}, res, permission, elevated);
		return res;
	};

	await t('unknown guild 404, banned guild 451, before anything else', async () => {
		assert.strictEqual((await run(gateFor({ guildExists: false }), 'staff', false)).status, 404);
		assert.strictEqual((await run(gateFor({
			banned: true,
			permissions: new Set(['staff']),
		}), 'staff', false)).status, 451);
	});

	await t('a held permission passes with nothing sent; a missing one is 403', async () => {
		const ok = await run(gateFor({ permissions: new Set(['staff']) }), 'staff', false, { scopes: [] });
		assert.strictEqual(ok.status, undefined);
		assert.strictEqual(ok.sent, null);
		assert.strictEqual((await run(gateFor({ permissions: new Set(['staff']) }), 'feedback', false)).status, 403);
		assert.strictEqual((await run(gateFor({ permissions: new Set(['feedback']) }), 'settings', true)).status, 403);
	});

	await t('the elevated scope is still required for settings and feedback, even when the permission is held', async () => {
		const gate = gateFor({ permissions: new Set(['settings', 'feedback']) });
		for (const permission of ['settings', 'feedback']) {
			const res = await run(gate, permission, true, { scopes: [] });
			assert.strictEqual(res.status, 401);
			assert.strictEqual(res.sent.elevate, 'admin');
		}
		assert.strictEqual((await run(gate, 'settings', true)).status, undefined);
	});

	await t('a browser navigation without the scope is sent round the admin login, a service token is not', async () => {
		const gate = gateFor({
			browser: true,
			permissions: new Set(['settings']),
		});
		assert.deepStrictEqual((await run(gate, 'settings', true, { scopes: [] })).redirected, ['/auth/login?role=admin', 302]);
		assert.strictEqual((await run(gateFor({ permissions: new Set(['settings']) }), 'settings', true, {
			id: 'op',
			scopes: [],
			service: true,
		})).status, undefined);
		assert.strictEqual((await run(gateFor({ permissions: new Set(['settings']) }), 'settings', true, {
			id: 'someone',
			scopes: [],
			service: true,
		})).status, 401);
	});

	await t('a requester who is not a member stops the chain', async () => {
		const res = await run(gateFor({ member: null }), 'staff', false);
		assert.strictEqual(res.status, undefined);
	});

	console.log('\ngetPermissions\n');

	const member = ({
		id = 'u', roles = [], manage = false, owner = false, supers = [], staffRoles = [], rolePermissions = null,
	}) => {
		const store = new Map();
		if (staffRoles) store.set('cache/guild-staff:g', staffRoles);
		const prismaReads = { n: 0 };
		const client = {
			keyv: {
				delete: async k => store.delete(k),
				get: async k => store.get(k),
				set: async (k, v) => store.set(k, v),
			},
			prisma: {
				guild: {
					findUnique: async () => {
						prismaReads.n++;
						return { rolePermissions };
					},
				},
			},
			supers,
		};
		const guild = {
			client,
			id: 'g',
			members: {
				cache: new Map(),
				fetch: async () => {
					throw new Error('unused');
				},
			},
			ownerId: owner ? id : 'someone-else',
		};
		const m = {
			guild,
			id,
			permissions: new PermissionsBitField(manage ? PermissionsBitField.Flags.ManageGuild : 0n),
			roles: { cache: new Map(roles.map(r => [r, {}])) },
		};
		guild.members.cache.set(id, m);
		return {
			guild,
			m,
			prismaReads,
		};
	};

	await t('a plain member with a granted role gets that grant; the same member without it gets nothing', async () => {
		const map = { [ROLE_A]: ['feedback'] };
		assert.deepStrictEqual(sorted(await users.getPermissions(member({
			roles: [ROLE_A],
			rolePermissions: map,
		}).m)), ['feedback']);
		assert.deepStrictEqual(sorted(await users.getPermissions(member({
			roles: [ROLE_B],
			rolePermissions: map,
		}).m)), []);
	});

	await t('a configured staff role holds the staff dashboard with no map at all', async () => {
		assert.deepStrictEqual(sorted(await users.getPermissions(member({
			roles: [ROLE_B],
			staffRoles: [ROLE_B],
		}).m)), ['staff']);
	});

	await t('manager, owner and operator hold everything and the map is not read', async () => {
		for (const opts of [{ manage: true }, { owner: true }, {
			id: 'op',
			supers: ['op'],
		}]) {
			const {
				m, prismaReads,
			} = member({
				...opts,
				rolePermissions: { [ROLE_A]: [] },
			});
			assert.deepStrictEqual(sorted(await users.getPermissions(m)), [...P.PERMISSIONS].sort());
			assert.strictEqual(prismaReads.n, 0);
		}
	});

	await t('the map is read once, cached, and read again after invalidation', async () => {
		const {
			m, guild, prismaReads,
		} = member({
			roles: [ROLE_A],
			rolePermissions: { [ROLE_A]: ['settings'] },
		});
		await users.getPermissions(m);
		await users.getPermissions(m);
		assert.strictEqual(prismaReads.n, 1);
		await users.invalidateRolePermissions(guild);
		await users.getPermissions(m);
		assert.strictEqual(prismaReads.n, 2);
	});

	console.log('\nRoutes\n');

	const apiRoot = path.join(root, 'src', 'routes', 'api');
	const files = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
	const routes = files(apiRoot).filter(f => f.endsWith('.js')).map(f => ({
		file: path.relative(root, f).split(path.sep).join('/'),
		hooks: [...fs.readFileSync(f, 'utf8').matchAll(/onRequest:\s*\[([^\]]*)\]/g)].map(m => m[1].split(',').map(h => h.trim().replace('fastify.', ''))),
	}));

	await t('every route under /api/admin/guilds/:guild is behind isAdmin or canViewFeedback, and only the feedback list uses the latter', () => {
		const admin = routes.filter(r => r.file.includes('/admin/guilds/[guild]'));
		assert.ok(admin.length > 20, 'route scan found too few admin routes');
		const bad = [];
		for (const r of admin) {
			assert.ok(r.hooks.length, `${r.file} has no onRequest`);
			for (const h of r.hooks) {
				const ok = h.includes('authenticate') && (h.includes('isAdmin') || h.includes('canViewFeedback')) && h.length === 2;
				if (!ok) bad.push(`${r.file}: ${h.join(', ')}`);
			}
		}
		assert.deepStrictEqual(bad, []);
		const feedback = admin.filter(r => r.hooks.some(h => h.includes('canViewFeedback'))).map(r => r.file);
		assert.deepStrictEqual(feedback, ['src/routes/api/admin/guilds/[guild]/feedback/index.js']);
	});

	await t('deleting feedback still needs the settings permission', () => {
		const r = routes.find(x => x.file === 'src/routes/api/admin/guilds/[guild]/feedback/[ticket].js');
		assert.ok(r.hooks.every(h => h.includes('isAdmin') && !h.includes('canViewFeedback')));
	});

	await t('every member-level guild route keeps a guild hook', () => {
		const member = routes.filter(r => r.file.includes('/api/guilds/[guild]'));
		assert.ok(member.length >= 4);
		for (const r of member) {
			assert.ok(r.hooks.every(h => h.includes('isMember') || h.includes('isStaff')), `${r.file}: ${JSON.stringify(r.hooks)}`);
		}
	});

	console.log('\nSchema\n');

	await t('both schemas have a nullable Json rolePermissions on Guild, and both providers have the migration', () => {
		for (const db of ['postgresql', 'mysql']) {
			const schema = fs.readFileSync(path.join(root, 'db', db, 'schema.prisma'), 'utf8');
			const guild = schema.slice(schema.indexOf('model Guild {'), schema.indexOf('@@map("guilds")'));
			assert.match(guild, /^\s+rolePermissions\s+Json\?\s*$/m, db);
			const dir = fs.readdirSync(path.join(root, 'db', db, 'migrations')).filter(d => d.endsWith('_role_permissions'));
			assert.strictEqual(dir.length, 1, db);
			const sql = fs.readFileSync(path.join(root, 'db', db, 'migrations', dir[0], 'migration.sql'), 'utf8');
			assert.match(sql, /rolePermissions/);
			assert.doesNotMatch(sql, /NOT NULL/);
		}
	});

	await t('an exported guild with grants imports, and the grants are dropped', () => {
		const F = require(path.join(root, 'src', 'lib', 'schemas', 'importable'));
		assert.ok(!F.GUILD_FIELDS.includes('rolePermissions'));
		assert.ok(!F.GUILD_SETTINGS_FIELDS.includes('rolePermissions'));
		const picked = F.pick({
			locale: 'en-GB',
			rolePermissions: { [ROLE_A]: ['settings'] },
		}, F.GUILD_FIELDS, 'guild setting', F.GUILD_IGNORED_FIELDS);
		assert.deepStrictEqual(picked, { locale: 'en-GB' });
	});

	console.log(`\n${pass} passed${process.exitCode ? ', with failures' : ''}\n`);
})();

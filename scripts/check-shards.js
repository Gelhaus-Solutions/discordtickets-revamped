/**
 * Checks sharding: which process owns a guild, and everything that has to agree
 * on that answer.
 *
 * The rule the whole feature rests on is that all work for a guild runs on the
 * process holding its shard. So what is checked here is each place that has to
 * pick that process: the formula (Discord's, duplicated in the Temporal layer,
 * which cannot import it), the queue a workflow starts on, which queues a
 * process polls, where an HTTP request is sent, and that the processes only
 * trust each other with the shared key. Unsharded is checked as hard as
 * sharded: it is what every existing install runs, and it must not move.
 *
 * The HTTP half runs against real local servers, so a forwarded request's
 * method, body, cookies, status and headers are what is asserted, not a mock's
 * idea of them.
 */
const assert = require('assert');
const http = require('http');
const path = require('path');
const vm = require('vm');
const fs = require('fs');

process.env.ENCRYPTION_KEY = 'k'.repeat(64);

const root = path.join(__dirname, '..');
const S = require(path.join(root, 'src', 'lib', 'shards'));
const H = require(path.join(root, 'src', 'lib', 'shards-http'));

let pass = 0;
const queue = [];
const t = (name, fn) => queue.push([name, fn]);

// The Temporal layer's copy, compiled from source so there is no build step.
const ts = require('typescript');
const compiled = ts.transpileModule(
	fs.readFileSync(path.join(root, 'src', 'temporal', 'shards.ts'), 'utf8'),
	{
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2021,
		},
	},
).outputText;
const T = {};
vm.runInNewContext(compiled, {
	BigInt,
	Number,
	exports: T,
	process,
});

const withShards = (count, fn) => async () => {
	const before = process.env.SHARD_COUNT;
	if (count === undefined) delete process.env.SHARD_COUNT;
	else process.env.SHARD_COUNT = String(count);
	try {
		await fn();
	} finally {
		if (before === undefined) delete process.env.SHARD_COUNT;
		else process.env.SHARD_COUNT = before;
	}
};

const GUILDS = ['175928847299117063', '1', '4194304', '1203947561029384756', '81384788765712384', '999999999999999999'];

// ── the formula ──────────────────────────────────────────────────────────────
t('the shard is (id >> 22) % count, as Discord defines it', () => {
	for (const count of [2, 3, 4, 7, 16]) {
		for (const id of GUILDS) {
			const expected = Number((BigInt(id) >> 22n) % BigInt(count));
			assert.strictEqual(S.shardForGuild(id, count), expected);
			assert.strictEqual(T.shardForGuild(id, count), expected, 'the Temporal copy must agree');
		}
	}
});
t('a snowflake past 2^53 is not rounded', () => {
	// 2^60 + 2^22 loses its low bits as a Number; as a BigInt it is shard 1 of 2.
	assert.strictEqual(S.shardForGuild('1152921504611041280', 2), 1);
	assert.strictEqual(T.shardForGuild('1152921504611041280', 2), 1);
});
t('unsharded, every guild is shard 0', () => {
	for (const id of GUILDS) {
		assert.strictEqual(S.shardForGuild(id, 1), 0);
		assert.strictEqual(T.shardForGuild(id, 1), 0);
	}
});

// ── configuration ────────────────────────────────────────────────────────────
t('no SHARD_COUNT is unsharded and primary', () => {
	for (const env of [{}, { SHARD_COUNT: '' }, { SHARD_COUNT: '1' }, {
		SHARD_COUNT: '1',
		SHARD_IDS: '0',
	}]) {
		const c = S.loadShardConfig(env);
		assert.strictEqual(c.enabled, false);
		assert.strictEqual(c.primary, true);
		assert.strictEqual(c.count, 1);
	}
});
t('ids and ranges parse, sort and deduplicate', () => {
	assert.deepStrictEqual(S.parseShardIds('5, 0-2,1', 8), [0, 1, 2, 5]);
});
t('bad shard settings are refused with a reason', () => {
	assert.throws(() => S.loadShardConfig({ SHARD_COUNT: 'two' }), /SHARD_COUNT/);
	assert.throws(() => S.loadShardConfig({ SHARD_COUNT: '0' }), /SHARD_COUNT/);
	assert.throws(() => S.loadShardConfig({ SHARD_COUNT: '4' }), /SHARD_IDS is required/);
	assert.throws(() => S.loadShardConfig({
		SHARD_COUNT: '4',
		SHARD_IDS: '4',
	}), /does not exist/);
	assert.throws(() => S.loadShardConfig({
		SHARD_COUNT: '4',
		SHARD_IDS: '3-1',
	}), /ends before/);
	assert.throws(() => S.loadShardConfig({
		SHARD_COUNT: '4',
		SHARD_IDS: 'a',
	}), /not a shard id/);
	assert.throws(() => S.loadShardConfig({
		SHARD_COUNT: '4',
		SHARD_IDS: '0',
		SHARD_PEERS: '1-2=ftp://x',
	}), /http/);
	assert.throws(() => S.loadShardConfig({
		SHARD_COUNT: '4',
		SHARD_IDS: '0',
		SHARD_PEERS: '1=http://a;1=http://b',
	}), /twice/);
});
t('primary is whoever holds shard 0', () => {
	assert.strictEqual(S.loadShardConfig({
		SHARD_COUNT: '4',
		SHARD_IDS: '0-1',
	}).primary, true);
	assert.strictEqual(S.loadShardConfig({
		SHARD_COUNT: '4',
		SHARD_IDS: '2-3',
	}).primary, false);
});
t('one peer list can be shared: our own shards are not peers', () => {
	const c = S.loadShardConfig({
		SHARD_COUNT: '4',
		SHARD_IDS: '0-1',
		SHARD_PEERS: '0-1=http://a:1/;2-3=http://b:2',
	});
	assert.deepStrictEqual([...c.peers.keys()], [2, 3]);
	assert.deepStrictEqual(S.peerUrls(c), ['http://b:2']);
});
t('ownerOf says local, or where to go, or that it cannot say', () => {
	const c = S.loadShardConfig({
		SHARD_COUNT: '2',
		SHARD_IDS: '0',
		SHARD_PEERS: '1=http://b:2',
	});
	const mine = GUILDS.find(id => S.shardForGuild(id, 2) === 0);
	const theirs = GUILDS.find(id => S.shardForGuild(id, 2) === 1);
	assert.strictEqual(S.ownerOf(c, mine).local, true);
	assert.deepStrictEqual(S.ownerOf(c, theirs), {
		local: false,
		shard: 1,
		url: 'http://b:2',
	});
	const lonely = S.loadShardConfig({
		SHARD_COUNT: '2',
		SHARD_IDS: '0',
	});
	assert.strictEqual(S.ownerOf(lonely, theirs).url, null);
	assert.strictEqual(S.ownerOf(S.loadShardConfig({}), theirs).local, true);
});

// ── Temporal queues ──────────────────────────────────────────────────────────
t('unsharded keeps the one configured queue, for every guild', withShards(undefined, () => {
	assert.strictEqual(T.queueForGuild('discord-tickets', '175928847299117063'), 'discord-tickets');
	assert.strictEqual(T.queueForGuild('discord-tickets', null), 'discord-tickets');
	assert.deepStrictEqual([...T.queuesToPoll('discord-tickets', {
		ids: [0],
		primary: true,
	})], ['discord-tickets']);
	assert.deepStrictEqual([...T.queuesToPoll('discord-tickets')], ['discord-tickets']);
}));
t('sharded, a guild starts on its own shard\'s queue', withShards(4, () => {
	for (const id of GUILDS) {
		assert.strictEqual(T.queueForGuild('q', id), `q-shard-${S.shardForGuild(id, 4)}`);
	}
}));
t('sharded, a workflow without a guild is refused rather than misrouted', withShards(4, () => {
	assert.throws(() => T.queueForGuild('q', undefined), /guild id is required/);
	assert.throws(() => T.queueForGuild('q', ''), /guild id is required/);
}));
t('a process polls its shards, and the base queue only if it is primary', withShards(4, () => {
	assert.deepStrictEqual([...T.queuesToPoll('q', {
		ids: [0, 1],
		primary: true,
	})], ['q-shard-0', 'q-shard-1', 'q']);
	assert.deepStrictEqual([...T.queuesToPoll('q', {
		ids: [2, 3],
		primary: false,
	})], ['q-shard-2', 'q-shard-3']);
}));
t('every guild lands on a queue some process polls', withShards(4, () => {
	const polled = new Set([
		...T.queuesToPoll('q', {
			ids: [0, 1],
			primary: true,
		}),
		...T.queuesToPoll('q', {
			ids: [2, 3],
			primary: false,
		}),
	]);
	for (const id of GUILDS) assert.ok(polled.has(T.queueForGuild('q', id)));
}));
t('a queue names its shard, and the base queue names none', () => {
	assert.strictEqual(T.shardOfTaskQueue('q', 'q-shard-3'), 3);
	assert.strictEqual(T.shardOfTaskQueue('q', 'q'), null);
	assert.strictEqual(T.shardOfTaskQueue('q', 'q-shard-x'), null);
	assert.strictEqual(T.shardOfTaskQueue('q', 'other-shard-1'), null);
});

// ── peers trust each other only with the key ────────────────────────────────
t('a signed call verifies, a stale or forged one does not', () => {
	const now = Date.now();
	assert.strictEqual(H.verify(H.sign(now), now), true);
	assert.strictEqual(H.verify(H.sign(now - 61_000), now), false, 'older than a minute');
	assert.strictEqual(H.verify(H.sign(now + 61_000), now), false, 'from the future');
	assert.strictEqual(H.verify(`${now}.${'0'.repeat(64)}`, now), false);
	assert.strictEqual(H.verify(undefined), false);
	assert.strictEqual(H.verify('garbage'), false);
	const tampered = H.sign(now).replace(/^\d+/, String(now + 1));
	assert.strictEqual(H.verify(tampered, now), false, 'the timestamp is covered');
});
t('only a verified peer may name the client address', () => {
	assert.strictEqual(H.clientAddress({
		headers: { 'x-shard-client-ip': '6.6.6.6' },
		ip: '1.1.1.1',
	}), '1.1.1.1');
	assert.strictEqual(
		H.clientAddress({
			headers: {
				'x-shard-auth': H.sign(),
				'x-shard-client-ip': '6.6.6.6',
			},
			ip: '1.1.1.1',
		}),
		'6.6.6.6',
	);
});

// ── forwarding, against real servers ────────────────────────────────────────
const listen = handler => new Promise(resolve => {
	const server = http.createServer(handler);
	server.listen(0, '127.0.0.1', () => resolve({
		close: () => new Promise(done => server.close(done)),
		url: `http://127.0.0.1:${server.address().port}`,
	}));
});
const readBody = req => new Promise(resolve => {
	const chunks = [];
	req.on('data', c => chunks.push(c));
	req.on('end', () => resolve(Buffer.concat(chunks).toString()));
});

/** The parts of a Fastify reply the router uses. */
const fakeReply = () => {
	const reply = {
		body: undefined,
		code(status) {
			reply.status = status;
			return reply;
		},
		header(name, value) {
			reply.headers[name] = value;
			return reply;
		},
		headers: {},
		send(body) {
			reply.body = body;
			reply.sent = true;
			return reply;
		},
		status: 200,
	};
	return reply;
};
const drain = async stream => {
	if (!stream) return '';
	const chunks = [];
	for await (const c of stream) chunks.push(Buffer.from(c));
	return Buffer.concat(chunks).toString();
};
const log = {
	error() {},
	warn() {},
};
const OURS = GUILDS.find(id => S.shardForGuild(id, 2) === 0);
const THEIRS = GUILDS.find(id => S.shardForGuild(id, 2) === 1);
const clientFor = (url, extra = {}) => ({
	log,
	shardConfig: S.loadShardConfig({
		SHARD_COUNT: '2',
		SHARD_IDS: '0',
		...(url ? { SHARD_PEERS: `1=${url}` } : {}),
	}),
	...extra,
});
const requestFor = (guild, over = {}) => ({
	headers: {},
	ip: '203.0.113.9',
	method: 'GET',
	params: { guild },
	raw: { url: `/api/guilds/${guild}/tickets?page=2` },
	routeOptions: { url: '/api/guilds/:guild/tickets' },
	...over,
});

t('a guild we hold is not forwarded', async () => {
	const reply = fakeReply();
	const result = await H.createShardRouter(clientFor('http://127.0.0.1:1'))(requestFor(OURS), reply);
	assert.strictEqual(result, undefined);
	assert.strictEqual(reply.sent, undefined);
});
t('a request with no guild in it is not forwarded', async () => {
	const reply = fakeReply();
	const req = requestFor(OURS, {
		params: {},
		routeOptions: { url: '/api/locales' },
	});
	assert.strictEqual(await H.createShardRouter(clientFor('http://127.0.0.1:1'))(req, reply), undefined);
	assert.strictEqual(reply.sent, undefined);
});
t('a guild we do not hold is sent to its holder, and the answer relayed', async () => {
	const seen = {};
	const peer = await listen(async (req, res) => {
		seen.url = req.url;
		seen.method = req.method;
		seen.headers = req.headers;
		seen.body = await readBody(req);
		res.writeHead(201, {
			'content-type': 'application/json',
			'set-cookie': ['a=1; Path=/', 'b=2; Path=/'],
			'x-thing': 'yes',
		});
		res.end(JSON.stringify({ ok: true }));
	});
	try {
		const reply = fakeReply();
		const payload = JSON.stringify({ name: 'x'.repeat(5000) });
		const { Readable } = require('stream');
		const req = requestFor(THEIRS, {
			headers: {
				'content-length': String(Buffer.byteLength(payload)),
				'content-type': 'application/json',
				cookie: 'token=abc',
				host: 'tickets.example.com',
				'x-shard-client-ip': '6.6.6.6', // a client's own claim must not be passed on
			},
			method: 'POST',
			raw: Object.assign(Readable.from([payload]), { url: `/api/admin/guilds/${THEIRS}/settings?a=1` }),
		});
		await H.createShardRouter(clientFor(peer.url))(req, reply);
		assert.strictEqual(reply.status, 201);
		assert.strictEqual(JSON.parse(await drain(reply.body)).ok, true);
		assert.strictEqual(reply.headers['x-thing'], 'yes');
		assert.deepStrictEqual(reply.headers['set-cookie'], ['a=1; Path=/', 'b=2; Path=/']);
		assert.strictEqual(seen.url, `/api/admin/guilds/${THEIRS}/settings?a=1`);
		assert.strictEqual(seen.method, 'POST');
		assert.strictEqual(seen.body, payload, 'the body arrives whole');
		assert.strictEqual(seen.headers.cookie, 'token=abc', 'the member\'s own cookie goes along');
		assert.strictEqual(seen.headers['x-shard-client-ip'], '203.0.113.9', 'the address the first hop saw');
		assert.strictEqual(H.verify(seen.headers['x-shard-auth']), true);
		assert.strictEqual(seen.headers['x-shard-hop'], '1');
	} finally {
		await peer.close();
	}
});
t('a peer\'s error status is relayed, not turned into ours', async () => {
	const peer = await listen((req, res) => {
		res.writeHead(403, { 'content-type': 'application/json' });
		res.end('{"statusCode":403}');
	});
	try {
		const reply = fakeReply();
		await H.createShardRouter(clientFor(peer.url))(requestFor(THEIRS), reply);
		assert.strictEqual(reply.status, 403);
	} finally {
		await peer.close();
	}
});
t('a redirect from the holder is passed on, not followed', async () => {
	const peer = await listen((req, res) => {
		res.writeHead(302, { location: '/auth/login?r=%2Fx' });
		res.end();
	});
	try {
		const reply = fakeReply();
		await H.createShardRouter(clientFor(peer.url))(requestFor(THEIRS), reply);
		assert.strictEqual(reply.status, 302);
		assert.strictEqual(reply.headers.location, '/auth/login?r=%2Fx');
	} finally {
		await peer.close();
	}
});
t('a holder that is down is a 502, not a hang or a crash', async () => {
	const reply = fakeReply();
	await H.createShardRouter(clientFor('http://127.0.0.1:1'))(requestFor(THEIRS), reply);
	assert.strictEqual(reply.status, 502);
});
t('a holder nobody knows the address of is a 503 that says which shard', async () => {
	const reply = fakeReply();
	await H.createShardRouter(clientFor(null))(requestFor(THEIRS), reply);
	assert.strictEqual(reply.status, 503);
	assert.match(reply.body.message, /shard 1/);
});
t('a request already forwarded once is not forwarded again', async () => {
	const reply = fakeReply();
	await H.createShardRouter(clientFor('http://127.0.0.1:1'))(requestFor(THEIRS, { headers: { 'x-shard-hop': '1' } }), reply);
	assert.strictEqual(reply.status, 508);
});
t('a ticket route finds its guild through the ticket', async () => {
	const peer = await listen((req, res) => {
		res.writeHead(200);
		res.end('there');
	});
	try {
		const reply = fakeReply();
		const client = clientFor(peer.url, { prisma: { ticket: { findUnique: async () => ({ guildId: THEIRS }) } } });
		const req = requestFor(THEIRS, {
			params: { ticketId: '123' },
			raw: { url: '/transcript/123' },
			routeOptions: { url: '/transcript/:ticketId' },
		});
		await H.createShardRouter(client)(req, reply);
		assert.strictEqual(await drain(reply.body), 'there');
		const unknown = fakeReply();
		const none = clientFor(peer.url, { prisma: { ticket: { findUnique: async () => null } } });
		assert.strictEqual(await H.createShardRouter(none)(req, unknown), undefined, 'an unknown ticket falls through to its own 404');
	} finally {
		await peer.close();
	}
});
t('a malformed guild id is never turned into a request', async () => {
	const reply = fakeReply();
	const req = requestFor('../../etc', { params: { guild: '../../etc' } });
	assert.strictEqual(await H.createShardRouter(clientFor('http://127.0.0.1:1'))(req, reply), undefined);
	assert.strictEqual(reply.sent, undefined);
});

// ── totals across shards ────────────────────────────────────────────────────
const fakeGuild = (id, memberCount) => ({
	client: { rest: { cdn: { icon: () => 'cdn' } } },
	icon: null,
	id,
	memberCount,
	name: `g${id}`,
});
const withGuilds = (guilds, config) => ({
	guilds: { cache: new Map(guilds.map(g => [g.id, g])) },
	log,
	shardConfig: config,
});

t('unsharded counts only this process, as before', async () => {
	const client = withGuilds([fakeGuild('1', 10), fakeGuild('2', 5)], S.loadShardConfig({}));
	const all = await H.gatherGuilds(client);
	assert.strictEqual(all.guilds, 2);
	assert.strictEqual(all.members, 15);
	assert.strictEqual(all.partial, false);
});
t('totals add every shard\'s guilds and members, and filtering by id still finds them', async () => {
	let asked;
	const peer = await listen(async (req, res) => {
		asked = {
			auth: req.headers['x-shard-auth'],
			body: JSON.parse(await readBody(req)),
			url: req.url,
		};
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({
			found: [{
				id: '3',
				logo: 'l',
				memberCount: 7,
				name: 'g3',
			}],
			guilds: 1,
			members: 7,
		}));
	});
	try {
		const client = withGuilds([fakeGuild('1', 10)], S.loadShardConfig({
			SHARD_COUNT: '2',
			SHARD_IDS: '0',
			SHARD_PEERS: `1=${peer.url}`,
		}));
		const all = await H.gatherGuilds(client, { ids: ['1', '3'] });
		assert.strictEqual(all.guilds, 2);
		assert.strictEqual(all.members, 17);
		assert.deepStrictEqual(all.found.map(g => g.id).sort(), ['1', '3']);
		assert.strictEqual(all.partial, false);
		assert.strictEqual(asked.url, '/internal/shard/guilds');
		assert.deepStrictEqual(asked.body, { ids: ['1', '3'] });
		assert.strictEqual(H.verify(asked.auth), true);
	} finally {
		await peer.close();
	}
});
t('a peer that does not answer makes the total partial, not an error', async () => {
	const client = withGuilds([fakeGuild('1', 10)], S.loadShardConfig({
		SHARD_COUNT: '2',
		SHARD_IDS: '0',
		SHARD_PEERS: '1=http://127.0.0.1:1',
	}));
	const all = await H.gatherGuilds(client);
	assert.strictEqual(all.partial, true);
	assert.strictEqual(all.guilds, 1);
});
t('the local summary narrows to the ids asked for', async () => {
	const client = withGuilds([fakeGuild('1', 10), fakeGuild('2', 5)], S.loadShardConfig({}));
	const local = await H.summariseLocal(client, { ids: ['2'] });
	assert.deepStrictEqual(local.found.map(g => g.id), ['2']);
	assert.strictEqual(local.guilds, 2, 'the totals are still the whole process');
});

(async () => {
	for (const [name, fn] of queue) {
		try {
			await fn();
			pass++;
			console.log('  ok  ', name);
		} catch (e) {
			console.log('  FAIL', name, '\n       ', e.message);
			process.exitCode = 1;
		}
	}
	console.log(`\n${pass}/${queue.length} passed`);
})();

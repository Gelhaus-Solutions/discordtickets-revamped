/**
 * Talking to the other shard processes over HTTP.
 *
 * Two things need it. A request for a guild that another process holds is
 * forwarded there, because the routes read the gateway cache and only the
 * holder's is populated. And what is a sum over every guild (how many there
 * are, which of a user's servers have the bot) is asked of each process.
 *
 * Peers vouch for a call with an HMAC over a timestamp, keyed from
 * ENCRYPTION_KEY, which every process must share anyway to read the same
 * database. A forwarded request still carries the member's own cookie, so the
 * holder authenticates the member as it always does; the HMAC only lets it
 * trust the client address the first hop saw, for rate limiting.
 */
const {
	createHmac, hkdfSync, timingSafeEqual,
} = require('crypto');
const { Readable } = require('stream');
const {
	ownerOf, peerUrls,
} = require('./shards');
const { iconURL } = require('./misc');

const AUTH = 'x-shard-auth';
const CLIENT_IP = 'x-shard-client-ip';
const HOP = 'x-shard-hop';
const MAX_SKEW_MS = 60_000;
const PEER_TIMEOUT_MS = 8_000;

/** Headers that describe one hop and must not be copied to the next. */
const HOP_BY_HOP = new Set([
	'connection',
	'content-encoding',
	'content-length',
	'host',
	'keep-alive',
	'transfer-encoding',
	'upgrade',
]);

let key;
const secret = () => {
	key ??= Buffer.from(hkdfSync(
		'sha256',
		process.env.ENCRYPTION_KEY,
		Buffer.alloc(0),
		'discord-tickets:shard-peer:v1',
		32,
	));
	return key;
};

const mac = timestamp => createHmac('sha256', secret()).update(`peer:${timestamp}`).digest('hex');

/** A header value proving the caller holds the shared key, good for a minute. */
function sign(now = Date.now()) {
	return `${now}.${mac(now)}`;
}

/**
 * @param {string | undefined} value
 * @returns {boolean}
 */
function verify(value, now = Date.now()) {
	if (typeof value !== 'string') return false;
	const [timestamp, given] = value.split('.');
	if (!/^\d+$/.test(timestamp ?? '') || !given) return false;
	if (Math.abs(now - Number(timestamp)) > MAX_SKEW_MS) return false;
	const expected = Buffer.from(mac(timestamp));
	const actual = Buffer.from(given);
	return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Whether a request came from a peer, as opposed to claiming to. */
const isPeerRequest = req => verify(req.headers[AUTH]);

/**
 * The address a request really came from: for a forwarded one, the address the
 * first hop saw.
 */
const clientAddress = req => (isPeerRequest(req) && req.headers[CLIENT_IP]) || req.ip;

/**
 * Routes whose guild is not in the path.
 *
 * @type {Record<string, (req: any, client: any) => Promise<string | null | undefined>>}
 */
const GUILD_RESOLVERS = {
	'/transcript/:ticketId': async (req, client) => (await client.prisma.ticket.findUnique({
		select: { guildId: true },
		where: { id: req.params.ticketId },
	}))?.guildId,
};

/**
 * Send a request to the process that holds its guild, and relay the answer.
 *
 * @param {import('fastify').FastifyRequest} req
 * @param {import('fastify').FastifyReply} res
 * @param {string} base the holder's address
 */
async function forward(req, res, base) {
	const headers = {};
	for (const [name, value] of Object.entries(req.headers)) {
		if (!HOP_BY_HOP.has(name) && name !== AUTH && name !== CLIENT_IP && name !== HOP) headers[name] = value;
	}
	// `content-length` is a hop header for the answer but not for the question:
	// a streamed body is only valid with the length it was sent with.
	if (req.headers['content-length']) headers['content-length'] = req.headers['content-length'];
	headers[AUTH] = sign();
	headers[CLIENT_IP] = req.ip;
	headers[HOP] = '1';
	headers['x-forwarded-host'] = req.headers.host ?? '';

	const init = {
		headers,
		method: req.method,
		redirect: 'manual',
		signal: AbortSignal.timeout(10 * 60_000),
	};
	if (req.method !== 'GET' && req.method !== 'HEAD') {
		init.body = Readable.toWeb(req.raw);
		init.duplex = 'half';
	}

	const upstream = await fetch(new URL(req.raw.url, base), init);
	for (const [name, value] of upstream.headers) {
		if (!HOP_BY_HOP.has(name) && name !== 'set-cookie') res.header(name, value);
	}
	const cookies = upstream.headers.getSetCookie?.() ?? [];
	if (cookies.length > 0) res.header('set-cookie', cookies);
	res.code(upstream.status);
	return res.send(upstream.body ? Readable.fromWeb(upstream.body) : null);
}

/**
 * The `onRequest` hook that sends a guild's requests to the process holding it.
 *
 * Runs before the route's own `authenticate`, so the holder, which has the
 * guild, is the one that answers who may see it.
 *
 * @param {import('../client')} client
 */
function createShardRouter(client) {
	const config = client.shardConfig;
	return async function shardRouter(req, res) {
		if (!config.enabled) return;
		let guildId = req.params?.guild;
		if (guildId === undefined) {
			const resolve = GUILD_RESOLVERS[req.routeOptions?.url];
			if (!resolve) return;
			try {
				guildId = await resolve(req, client);
			} catch (error) {
				client.log.error(error);
				return;
			}
		}
		if (typeof guildId !== 'string' || !/^\d{5,25}$/.test(guildId)) return;

		const owner = ownerOf(config, guildId);
		if (owner.local) return;

		if (req.headers[HOP]) {
			// Two processes each believing the other holds it. Answering is the
			// only way to stop the ping-pong.
			return res.code(508).send({
				error: 'Loop Detected',
				message: `Shard ${owner.shard} is not where this process thinks it is; check SHARD_IDS and SHARD_PEERS.`,
				statusCode: 508,
			});
		}
		if (!owner.url) {
			return res.code(503).send({
				error: 'Service Unavailable',
				message: `This server is held by shard ${owner.shard}, which is not in SHARD_PEERS.`,
				statusCode: 503,
			});
		}
		try {
			return await forward(req, res, owner.url);
		} catch (error) {
			client.log.error('Could not reach shard %d at %s: %s', owner.shard, owner.url, error?.message ?? error);
			return res.code(502).send({
				error: 'Bad Gateway',
				message: `Shard ${owner.shard} did not answer.`,
				statusCode: 502,
			});
		}
	};
}

/**
 * What this process knows of the guilds it holds.
 *
 * @param {import('../client')} client
 * @param {{ ids?: string[], userId?: string }} [options] ids narrows the answer,
 *   and a user id adds that member's privilege level in each guild
 * @returns {Promise<{ guilds: number, members: number, found: object[] }>}
 */
async function summariseLocal(client, {
	ids, userId,
} = {}) {
	const { getPrivilegeLevel } = require('./users');
	const wanted = ids ? new Set(ids) : null;
	let members = 0;
	const found = [];
	for (const guild of client.guilds.cache.values()) {
		members += guild.memberCount;
		if (wanted && !wanted.has(guild.id)) continue;
		const entry = {
			id: guild.id,
			logo: iconURL(guild),
			memberCount: guild.memberCount,
			name: guild.name,
		};
		if (userId) {
			// Not a member (any more) is no reason to fail the whole list.
			const member = await guild.members.fetch(userId).catch(() => null);
			if (!member) continue;
			entry.privilegeLevel = await getPrivilegeLevel(member);
		}
		found.push(entry);
	}
	return {
		found,
		guilds: client.guilds.cache.size,
		members,
	};
}

/** Ask one peer; never throws, because one process down must not fail the rest. */
async function askPeer(client, url, body) {
	try {
		const response = await fetch(new URL('/internal/shard/guilds', url), {
			body: JSON.stringify(body),
			headers: {
				[AUTH]: sign(),
				'content-type': 'application/json',
			},
			method: 'POST',
			signal: AbortSignal.timeout(PEER_TIMEOUT_MS),
		});
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		return await response.json();
	} catch (error) {
		client.log.warn('Shard peer %s did not answer: %s', url, error?.message ?? error);
		return null;
	}
}

/**
 * The guilds across every shard, this process's and each peer's.
 *
 * Unsharded it is this process's, as it always was.
 *
 * @param {import('../client')} client
 * @param {{ ids?: string[], userId?: string }} [options]
 */
async function gatherGuilds(client, options = {}) {
	const local = await summariseLocal(client, options);
	const answers = await Promise.all(peerUrls(client.shardConfig).map(url => askPeer(client, url, options)));
	const total = {
		found: [...local.found],
		guilds: local.guilds,
		members: local.members,
		// Whether every peer answered: a total missing a shard is a lower bound.
		partial: false,
	};
	for (const answer of answers) {
		if (!answer) {
			total.partial = true;
			continue;
		}
		total.found.push(...answer.found);
		total.guilds += answer.guilds;
		total.members += answer.members;
	}
	return total;
}

module.exports = {
	AUTH,
	clientAddress,
	createShardRouter,
	gatherGuilds,
	isPeerRequest,
	sign,
	summariseLocal,
	verify,
};

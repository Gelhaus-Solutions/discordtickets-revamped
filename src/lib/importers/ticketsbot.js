/**
 * Reader for the data export of the Tickets bot (ticketsbot.net, and its
 * successor ticketsbot.cloud), from <https://export.ticketsbot.net>.
 *
 * The format is the one its own importer validates
 * (github.com/TicketsBot-cloud/import-sync, `validator/`): a ZIP holding
 * `data.json` for the settings and the ticket rows, and `transcripts/<n>.json`
 * for each ticket's messages, where `<n>` is the ticket's number. The export
 * comes as two ZIPs, one for the data and one for the transcripts, and an
 * archive holding both is read the same way.
 *
 * Both files carry ed25519 signatures (`*.sig`). They are ignored: only the
 * source's own importer holds the public key, and the signature proves where a
 * file came from, which an importer into the owner's own server has no need
 * to ask.
 *
 * Snowflakes are written as bare numbers in some places and strings in others,
 * so everything goes through the lossless parser.
 */
const { parseLossless } = require('./lossless-json');
const { snowflake } = require('./payload');

const DATA_FILE = 'data.json';
const TRANSCRIPT_RE = /^transcripts\/(\d{1,9})\.json$/;
const GUILD_FILE = 'guild_id.txt';

const MAX_DATA_BYTES = 200 * 1024 * 1024;
const MAX_TRANSCRIPT_BYTES = 25 * 1024 * 1024;

/**
 * @typedef {object} ArchiveEntry
 * @property {string} path
 * @property {number} size uncompressed size
 * @property {() => Promise<Buffer>} read
 */

/** @param {unknown} value */
const list = value => (Array.isArray(value) ? value : []);

/** @param {unknown} value */
function toDate(value) {
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Index `[{ ticket_id, data }]` rows by ticket number.
 * @template T
 * @param {unknown} rows
 * @returns {Map<number, T>}
 */
function byTicket(rows) {
	const map = new Map();
	for (const row of list(rows)) {
		if (row && Number.isInteger(row.ticket_id)) map.set(row.ticket_id, row.data);
	}
	return map;
}

/**
 * @param {unknown} avatar
 * @returns {string|null}
 */
const avatarHash = avatar => (typeof avatar === 'string' && avatar ? avatar : null);

/**
 * One transcript: a bare array of messages (version 1) or an object with
 * `version`, `entities` and `messages` (version 2).
 * @param {unknown} parsed
 * @returns {{messages: import('./normalised').NormalisedMessage[], users: import('./normalised').NormalisedUser[]}}
 */
function readTranscript(parsed) {
	const users = new Map();
	const messages = [];

	const addUser = user => {
		const id = snowflake(user?.id);
		if (!id || users.has(id)) return;
		users.set(id, {
			avatar: avatarHash(user.avatar),
			bot: !!user.bot,
			id,
			username: typeof user.username === 'string' ? user.username : undefined,
		});
	};

	const add = (message, author) => {
		const id = snowflake(message?.id);
		const authorId = snowflake(author);
		const createdAt = toDate(message?.timestamp);
		if (!id || !authorId || !createdAt) return;
		messages.push({
			attachments: list(message.attachments),
			authorId,
			content: typeof message.content === 'string' ? message.content : '',
			createdAt,
			embeds: list(message.embeds),
			id,
		});
	};

	if (Array.isArray(parsed)) {
		for (const message of parsed) {
			addUser(message?.author);
			add(message, message?.author?.id);
		}
	} else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.messages)) {
		for (const user of Object.values(parsed.entities?.users ?? {})) addUser(user);
		for (const message of parsed.messages) add(message, message?.author);
	} else {
		throw new Error('Not a Tickets transcript');
	}

	messages.sort((a, b) => a.createdAt - b.createdAt);
	return {
		messages,
		users: [...users.values()],
	};
}

/**
 * @param {ArchiveEntry[]} entries every file of every uploaded archive
 * @returns {Promise<import('./normalised').NormalisedArchive>}
 */
async function read(entries) {
	const dataEntry = entries.find(entry => entry.path === DATA_FILE);
	if (!dataEntry) {
		throw new Error('This is not a Tickets data export: there is no data.json. Upload the data archive, with the transcripts archive beside it if you have one.');
	}
	if (dataEntry.size > MAX_DATA_BYTES) throw new Error('data.json is larger than the importer accepts');

	const data = parseLossless((await dataEntry.read()).toString('utf8'));
	if (!data || typeof data !== 'object' || !Array.isArray(data.tickets)) throw new Error('data.json is not a Tickets data export');
	const sourceGuild = snowflake(data.guild_id);

	for (const entry of entries.filter(e => e.path === GUILD_FILE)) {
		const other = snowflake((await entry.read()).toString('utf8').trim());
		if (sourceGuild && other && other !== sourceGuild) {
			throw new Error('The data archive and the transcripts archive are from different servers');
		}
	}

	const transcriptEntries = new Map();
	for (const entry of entries) {
		const match = TRANSCRIPT_RE.exec(entry.path);
		if (match) transcriptEntries.set(Number(match[1]), entry);
	}

	const claims = byTicket(data.ticket_claims);
	const closeReasons = byTicket(data.close_reasons);
	const ratings = byTicket(data.service_ratings);
	const firstResponses = new Map();
	for (const row of list(data.first_response_times)) {
		if (row && Number.isInteger(row.ticket_id) && !firstResponses.has(row.ticket_id)) {
			firstResponses.set(row.ticket_id, row.response_time);
		}
	}

	const categories = [];
	const categoryKeys = new Set();
	for (const panel of list(data.panels)) {
		if (!Number.isInteger(panel?.panel_id) || typeof panel.title !== 'string' || !panel.title) continue;
		categoryKeys.add(String(panel.panel_id));
		categories.push({
			description: typeof panel.content === 'string' && panel.content ? panel.content : panel.title,
			discordCategory: snowflake(panel.category_id) ?? '0',
			emoji: panel.emoji_id ? '🎫' : (panel.emoji_name || '🎫'),
			key: String(panel.panel_id),
			name: panel.title.slice(0, 255),
		});
	}

	const warnings = [];
	const tickets = [];
	let withoutChannel = 0;
	let withoutTranscript = 0;
	let unreadable = 0;

	for (const row of list(data.tickets)) {
		const number = row?.id;
		const channelId = snowflake(row?.channel_id);
		const createdById = snowflake(row?.user_id);
		const createdAt = toDate(row?.open_time);
		if (!Number.isInteger(number) || number < 1 || !createdById || !createdAt) continue;
		if (!channelId) {
			withoutChannel++;
			continue;
		}

		let messages = [];
		let users = [];
		const transcript = transcriptEntries.get(number);
		if (!transcript) {
			withoutTranscript++;
		} else if (transcript.size > MAX_TRANSCRIPT_BYTES) {
			unreadable++;
		} else {
			try {
				({
					messages, users,
				} = readTranscript(parseLossless((await transcript.read()).toString('utf8'))));
			} catch {
				unreadable++;
			}
		}

		const closeTime = row.close_time ? toDate(row.close_time) : null;
		const closeMeta = closeReasons.get(number);
		const panelKey = Number.isInteger(row.panel_id) && categoryKeys.has(String(row.panel_id)) ? String(row.panel_id) : null;
		const responseNs = firstResponses.get(number);

		tickets.push({
			categoryKey: panelKey,
			channelId,
			claimedById: snowflake(claims.get(number)),
			closedAt: closeTime ?? messages[messages.length - 1]?.createdAt ?? createdAt,
			closedById: snowflake(closeMeta?.closed_by),
			closedReason: typeof closeMeta?.reason === 'string' && closeMeta.reason ? closeMeta.reason : null,
			createdAt,
			createdById,
			firstResponseAt: Number.isFinite(responseNs) ? new Date(createdAt.getTime() + Math.round(responseNs / 1e6)) : null,
			messages,
			openingMessageId: snowflake(row.welcome_message_id),
			rating: Number.isInteger(ratings.get(number)) ? ratings.get(number) : null,
			sourceNumber: number,
			users,
		});
	}

	if (withoutChannel) warnings.push(`${withoutChannel} tickets have no channel id in the export and were left out`);
	if (withoutTranscript && transcriptEntries.size) warnings.push(`${withoutTranscript} tickets have no transcript in the export and were imported without messages`);
	if (!transcriptEntries.size && tickets.length) warnings.push('The export has no transcripts, so tickets were imported without messages. Upload the transcripts archive with the data archive to include them');
	if (unreadable) warnings.push(`${unreadable} transcripts could not be read and were imported without messages`);

	tickets.sort((a, b) => a.sourceNumber - b.sourceNumber);
	return {
		categories,
		source: 'ticketsbot',
		tickets,
		warnings,
	};
}

module.exports = {
	MAX_DATA_BYTES,
	MAX_TRANSCRIPT_BYTES,
	read,
	readTranscript,
};

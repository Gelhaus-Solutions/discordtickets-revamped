/**
 * Reader for DiscordChatExporter's JSON output (github.com/Tyrrrz/DiscordChatExporter,
 * `-f Json`), the one export that works for the ticket channels of any bot,
 * Ticket Tool included, because it reads the channel rather than the bot.
 *
 * One file per channel, zipped. Each channel becomes one closed ticket:
 *
 * - the first message's author is the ticket's creator, bots skipped
 * - the first and last message give the open and close times
 * - there is no category, claim, reason or rating to read, so none is set
 *
 * Attachments and embeds are read as links. Where the exporter was run with
 * `--media`, its local paths are not web links and are dropped.
 */
const { parseLossless } = require('./lossless-json');
const { snowflake } = require('./payload');

const MAX_FILE_BYTES = 100 * 1024 * 1024;
// Only these carry something a person wrote.
const MESSAGE_TYPES = new Set(['Default', 'Reply']);

const list = value => (Array.isArray(value) ? value : []);

/** @param {unknown} hex `#rrggbb` */
const colour = hex => (typeof hex === 'string' && /^#[0-9a-f]{6}$/i.test(hex) ? parseInt(hex.slice(1), 16) : undefined);

/** @param {object} embed an embed as DiscordChatExporter writes it */
function embedFrom(embed) {
	const media = value => (value?.url ? { url: value.url } : undefined);
	return {
		author: embed.author ? {
			icon_url: embed.author.iconUrl,
			name: embed.author.name,
			url: embed.author.url,
		} : undefined,
		color: colour(embed.color),
		description: embed.description,
		fields: list(embed.fields),
		footer: embed.footer ? {
			icon_url: embed.footer.iconUrl,
			text: embed.footer.text,
		} : undefined,
		image: media(embed.image),
		thumbnail: media(embed.thumbnail),
		timestamp: embed.timestamp,
		title: embed.title,
		url: embed.url,
	};
}

/**
 * @param {object} channel one parsed channel file
 * @returns {import('./normalised').NormalisedTicket|null} null when it holds no human message
 */
function ticketFrom(channel) {
	const channelId = snowflake(channel.channel?.id);
	if (!channelId) return null;

	const users = new Map();
	const messages = [];
	for (const raw of list(channel.messages)) {
		if (!MESSAGE_TYPES.has(raw?.type)) continue;
		const id = snowflake(raw.id);
		const authorId = snowflake(raw.author?.id);
		const createdAt = new Date(raw.timestamp);
		if (!id || !authorId || Number.isNaN(createdAt.getTime())) continue;
		if (!users.has(authorId)) {
			users.set(authorId, {
				bot: !!raw.author.isBot,
				id: authorId,
				username: typeof raw.author.nickname === 'string' && raw.author.nickname ? raw.author.nickname : raw.author.name,
			});
		}
		messages.push({
			attachments: list(raw.attachments),
			authorId,
			content: typeof raw.content === 'string' ? raw.content : '',
			createdAt,
			embeds: list(raw.embeds).map(embedFrom),
			id,
		});
	}
	if (!messages.length) return null;

	messages.sort((a, b) => a.createdAt - b.createdAt);
	const creator = messages.find(message => !users.get(message.authorId).bot) ?? messages[0];
	return {
		categoryKey: null,
		channelId,
		closedAt: messages[messages.length - 1].createdAt,
		createdAt: messages[0].createdAt,
		createdById: creator.authorId,
		messages,
		openingMessageId: messages[0].id,
		sourceNumber: 0,
		users: [...users.values()],
	};
}

/**
 * @param {import('./ticketsbot').ArchiveEntry[]} entries
 * @returns {Promise<import('./normalised').NormalisedArchive>}
 */
async function read(entries) {
	const warnings = [];
	const tickets = [];
	let skipped = 0;
	let oversized = 0;
	let empty = 0;

	for (const entry of entries) {
		if (!/\.json$/i.test(entry.path) || entry.path.split('/').some(part => part.startsWith('.') || part === '__MACOSX')) continue;
		if (entry.size > MAX_FILE_BYTES) {
			oversized++;
			continue;
		}
		let parsed;
		try {
			parsed = parseLossless((await entry.read()).toString('utf8'));
		} catch {
			skipped++;
			continue;
		}
		// An asset that happens to be JSON is not a channel.
		if (!parsed || typeof parsed !== 'object' || !parsed.guild || !Array.isArray(parsed.messages)) {
			skipped++;
			continue;
		}
		const ticket = ticketFrom(parsed);
		if (ticket) tickets.push(ticket);
		else empty++;
	}

	if (!tickets.length) {
		throw new Error('No DiscordChatExporter channel files were found. Export with -f Json and upload the files as one ZIP.');
	}
	if (skipped) warnings.push(`${skipped} JSON files were not DiscordChatExporter channel exports and were skipped`);
	if (oversized) warnings.push(`${oversized} channel files were larger than the importer accepts and were skipped`);
	if (empty) warnings.push(`${empty} channels had no messages to import`);

	tickets.sort((a, b) => a.createdAt - b.createdAt);
	tickets.forEach((ticket, index) => {
		ticket.sourceNumber = index + 1;
	});
	return {
		categories: [],
		source: 'discordchatexporter',
		tickets,
		warnings,
	};
}

module.exports = {
	read,
	ticketFrom,
};

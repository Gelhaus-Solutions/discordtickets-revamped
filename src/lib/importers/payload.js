/**
 * Turns a normalised foreign ticket into the Prisma create payload for it.
 *
 * Every importer reads its own format into the same shape (see `normalised.js`
 * for what each field means), and this is the only place that shape becomes a
 * row. Nothing here is spread from the source file: each column is set by name,
 * so an archive cannot choose a primary key, a relation or a storage reference.
 */
const SNOWFLAKE = /^\d{1,19}$/;

/** @param {unknown} value */
function snowflake(value) {
	if (value === null || value === undefined) return null;
	const string = String(value);
	return SNOWFLAKE.test(string) ? string : null;
}

/**
 * Dates cross the worker boundary and reach Prisma as ISO strings.
 * @param {Date|string|null|undefined} value
 * @returns {string|null}
 */
function iso(value) {
	if (value === null || value === undefined) return null;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** @param {string} id */
function connectOrCreateUser(id) {
	return {
		connectOrCreate: {
			create: { id },
			where: { id },
		},
	};
}

/**
 * Only web links survive: an archive is untrusted, and the transcript renders
 * these into `href` and `src`, where a `javascript:` URL would run on click.
 * @param {unknown} value
 * @returns {string|null}
 */
function webUrl(value) {
	if (typeof value !== 'string' || value.length > 2048) return null;
	return /^https?:\/\//i.test(value) ? value : null;
}

/** @param {unknown} value @param {number} max */
const text = (value, max) => (typeof value === 'string' && value ? value.slice(0, max) : null);

/**
 * @param {unknown} raw an attachment as a source bot wrote it
 * @returns {object|null} the shape `TicketArchiver#saveMessage` stores
 */
function cleanAttachment(raw) {
	const url = webUrl(raw?.url);
	if (!url) return null;
	return {
		contentType: text(raw.contentType ?? raw.content_type, 255),
		id: snowflake(raw.id),
		name: text(raw.name ?? raw.filename ?? raw.fileName, 255) ?? 'file',
		size: Number.isFinite(raw.size ?? raw.fileSizeBytes) ? (raw.size ?? raw.fileSizeBytes) : null,
		url,
	};
}

/**
 * @param {unknown} raw an embed as a source bot wrote it
 * @returns {object|null} an embed in the Discord API shape, known keys only
 */
function cleanEmbed(raw) {
	if (!raw || typeof raw !== 'object') return null;
	const media = value => {
		const url = webUrl(value?.url);
		return url ? { url } : undefined;
	};
	const embed = {
		author: raw.author?.name
			? {
				icon_url: webUrl(raw.author.icon_url ?? raw.author.iconUrl) ?? undefined,
				name: text(raw.author.name, 256),
				url: webUrl(raw.author.url) ?? undefined,
			}
			: undefined,
		color: Number.isInteger(raw.color) ? raw.color : undefined,
		description: text(raw.description, 4096) ?? undefined,
		fields: (Array.isArray(raw.fields) ? raw.fields : [])
			.filter(field => field && typeof field.name === 'string')
			.slice(0, 25)
			.map(field => ({
				inline: !!(field.inline ?? field.isInline),
				name: text(field.name, 256) ?? '',
				value: text(field.value, 1024) ?? '',
			})),
		footer: raw.footer?.text
			? {
				icon_url: webUrl(raw.footer.icon_url ?? raw.footer.iconUrl) ?? undefined,
				text: text(raw.footer.text, 2048),
			}
			: undefined,
		image: media(raw.image),
		thumbnail: media(raw.thumbnail),
		timestamp: text(raw.timestamp, 64) ?? undefined,
		title: text(raw.title, 256) ?? undefined,
		url: webUrl(raw.url) ?? undefined,
	};
	return embed;
}

/**
 * The JSON an archived message's `content` column holds before encryption, the
 * same shape `TicketArchiver#saveMessage` writes.
 * @param {import('./normalised').NormalisedMessage} message
 */
function messageBody(message) {
	return JSON.stringify({
		attachments: (message.attachments ?? []).map(cleanAttachment).filter(Boolean).slice(0, 25),
		components: [],
		content: typeof message.content === 'string' ? message.content.slice(0, 20_000) : '',
		embeds: (message.embeds ?? []).map(cleanEmbed).filter(Boolean).slice(0, 10),
		reference: null,
	});
}

/**
 * @param {import('./normalised').NormalisedTicket} ticket
 * @param {object} options
 * @param {string} options.guildId
 * @param {number|null} options.categoryId id of the category it joins, if any
 * @param {number} options.number the ticket number it is stored under
 * @param {(value: string) => string} options.encrypt
 * @returns {[object, object[]]} the ticket create payload and its messages,
 *   which are inserted afterwards in one `createMany`
 */
function buildTicketCreate(ticket, {
	categoryId, encrypt, guildId, number,
}) {
	const id = snowflake(ticket.channelId);
	if (!id) throw new Error('A ticket needs a channel id to be stored under');
	const createdById = snowflake(ticket.createdById);
	if (!createdById) throw new Error(`Ticket ${id} has no valid creator`);

	const users = new Map();
	for (const user of ticket.users ?? []) {
		const userId = snowflake(user.id);
		if (userId) users.set(userId, user);
	}

	const messages = [];
	for (const message of ticket.messages ?? []) {
		const messageId = snowflake(message.id);
		const authorId = snowflake(message.authorId);
		if (!messageId || !authorId) continue;
		if (!users.has(authorId)) users.set(authorId, { id: authorId });
		messages.push({
			authorId,
			content: encrypt(messageBody(message)),
			createdAt: iso(message.createdAt),
			deleted: false,
			edited: false,
			external: false,
			id: messageId,
			ticketId: id,
		});
	}

	const data = {
		archivedUsers: {
			create: [...users.entries()].map(([userId, user]) => ({
				avatar: user.avatar ?? null,
				bot: !!user.bot,
				displayName: null,
				userId,
				username: user.username ? encrypt(user.username) : null,
			})),
		},
		closedAt: iso(ticket.closedAt),
		createdAt: iso(ticket.createdAt),
		createdBy: connectOrCreateUser(createdById),
		firstResponseAt: iso(ticket.firstResponseAt),
		guild: { connect: { id: guildId } },
		id,
		lastMessageAt: messages.length ? messages[messages.length - 1].createdAt : null,
		messageCount: messages.length,
		number,
		open: false,
		openingMessageId: snowflake(ticket.openingMessageId) ?? messages[0]?.id ?? id,
	};

	if (categoryId !== null && categoryId !== undefined) data.category = { connect: { id: categoryId } };

	const claimedById = snowflake(ticket.claimedById);
	if (claimedById) data.claimedBy = connectOrCreateUser(claimedById);

	const closedById = snowflake(ticket.closedById);
	if (closedById) data.closedBy = connectOrCreateUser(closedById);

	if (ticket.closedReason) data.closedReason = encrypt(String(ticket.closedReason));
	if (ticket.topic) data.topic = encrypt(String(ticket.topic));

	const rating = Number.isInteger(ticket.rating) && ticket.rating >= 1 && ticket.rating <= 5 ? ticket.rating : null;
	if (rating !== null) {
		data.feedback = {
			create: {
				createdAt: iso(ticket.closedAt ?? ticket.createdAt),
				guild: { connect: { id: guildId } },
				rating,
				user: connectOrCreateUser(createdById),
			},
		};
	}

	return [data, messages];
}

module.exports = {
	buildTicketCreate,
	cleanAttachment,
	cleanEmbed,
	messageBody,
	snowflake,
};

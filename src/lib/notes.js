/**
 * Staff notes: context about a member that follows them across every ticket, or
 * about one ticket.
 *
 * A note hangs off exactly one of the two. A note on a *member* is stored by
 * Discord user id and guild, not against a ticket, so it is there for the next
 * ticket and the one after; a note on a *ticket* goes with the ticket when it
 * is deleted.
 *
 * Everything here takes its collaborators (`prisma`, `encrypt`, `decrypt`) as
 * a context object. Notes are the one place staff write about a member rather
 * than to them, so the text is encrypted at rest like every other free-text
 * field, and keeping the codec injectable is what lets the spec run without a
 * key or a database.
 */

const MAX_LENGTH = 2000;

class NoteError extends Error {
	/**
	 * @param {string} message shown to the staff member as is
	 * @param {'invalid'|'not_found'|'forbidden'} code
	 */
	constructor(message, code = 'invalid') {
		super(message);
		this.name = 'NoteError';
		this.code = code;
	}
}

const isSnowflake = v => typeof v === 'string' && /^\d{17,19}$/.test(v);

/**
 * @param {unknown} content
 * @returns {string} the trimmed text
 * @throws {NoteError}
 */
function validateContent(content) {
	if (typeof content !== 'string' || content.trim().length === 0) {
		throw new NoteError('A note cannot be empty.');
	}
	const text = content.trim();
	if (text.length > MAX_LENGTH) {
		throw new NoteError(`A note can be at most ${MAX_LENGTH} characters.`);
	}
	return text;
}

/**
 * A note is about a member or about a ticket, never both and never neither.
 * @param {{ userId?: string|null, ticketId?: string|null }} scope
 * @returns {{ userId: string|null, ticketId: string|null }}
 * @throws {NoteError}
 */
function validateScope({
	userId = null, ticketId = null,
} = {}) {
	const hasUser = userId !== null && userId !== undefined;
	const hasTicket = ticketId !== null && ticketId !== undefined;
	if (hasUser === hasTicket) throw new NoteError('A note is about either a member or a ticket.');
	if (hasUser && !isSnowflake(userId)) throw new NoteError('userId is not a valid ID.');
	if (hasTicket && !isSnowflake(ticketId)) throw new NoteError('ticketId is not a valid ID.');
	return {
		ticketId: hasTicket ? ticketId : null,
		userId: hasUser ? userId : null,
	};
}

/** The default codec, loaded late: `crypto.js` throws without an encryption key. */
const defaultCodec = () => require('./crypto');

const codec = ctx => ({
	decrypt: ctx.decrypt ?? defaultCodec().decrypt,
	encrypt: ctx.encrypt ?? defaultCodec().encrypt,
});

/** A stored row as the callers see it: the text decrypted, nothing else changed. */
const present = (row, decrypt) => ({
	authorId: row.authorId,
	content: decrypt(row.content),
	createdAt: row.createdAt,
	edited: row.updatedAt.getTime() - row.createdAt.getTime() > 1000,
	guildId: row.guildId,
	id: row.id,
	ticketId: row.ticketId,
	updatedAt: row.updatedAt,
	userId: row.userId,
});

/**
 * @param {{ prisma: object, encrypt?: Function, decrypt?: Function }} ctx
 * @param {{ guildId: string, authorId: string, content: string, userId?: string|null, ticketId?: string|null }} input
 */
async function addNote(ctx, {
	guildId, authorId, content, userId = null, ticketId = null,
}) {
	const scope = validateScope({
		ticketId,
		userId,
	});
	const text = validateContent(content);
	if (scope.ticketId) {
		const ticket = await ctx.prisma.ticket.findUnique({
			select: { guildId: true },
			where: { id: scope.ticketId },
		});
		// "Not found" for a ticket in another server too: the caller has no
		// business learning that it exists.
		if (!ticket || ticket.guildId !== guildId) throw new NoteError('That ticket does not exist.', 'not_found');
	}
	const {
		decrypt, encrypt,
	} = codec(ctx);
	const row = await ctx.prisma.note.create({
		data: {
			authorId,
			content: encrypt(text),
			guildId,
			ticketId: scope.ticketId,
			userId: scope.userId,
		},
	});
	return present(row, decrypt);
}

/**
 * Notes on one member, newest first.
 * @returns {Promise<object[]>}
 */
async function listUserNotes(ctx, {
	guildId, userId,
}) {
	validateScope({ userId });
	const { decrypt } = codec(ctx);
	const rows = await ctx.prisma.note.findMany({
		orderBy: { createdAt: 'desc' },
		where: {
			guildId,
			userId,
		},
	});
	return rows.map(row => present(row, decrypt));
}

/**
 * Everything staff should see when they open a ticket: the notes on the ticket
 * itself and the notes on the member who opened it.
 * @returns {Promise<{ ticket: object[], user: object[], userId: string }|null>} null for a ticket that is not in this guild
 */
async function listTicketNotes(ctx, {
	guildId, ticketId,
}) {
	validateScope({ ticketId });
	const ticket = await ctx.prisma.ticket.findUnique({
		select: {
			createdById: true,
			guildId: true,
		},
		where: { id: ticketId },
	});
	if (!ticket || ticket.guildId !== guildId) return null;
	const { decrypt } = codec(ctx);
	const [ticketRows, user] = await Promise.all([
		ctx.prisma.note.findMany({
			orderBy: { createdAt: 'desc' },
			where: {
				guildId,
				ticketId,
			},
		}),
		listUserNotes(ctx, {
			guildId,
			userId: ticket.createdById,
		}),
	]);
	return {
		ticket: ticketRows.map(row => present(row, decrypt)),
		user,
		userId: ticket.createdById,
	};
}

/**
 * Find a note in this guild, or fail the way a missing one fails.
 * @throws {NoteError}
 */
async function requireNote(ctx, guildId, id) {
	const noteId = Number(id);
	const row = Number.isInteger(noteId) && noteId > 0
		? await ctx.prisma.note.findUnique({ where: { id: noteId } })
		: null;
	if (!row || row.guildId !== guildId) throw new NoteError('That note does not exist.', 'not_found');
	return row;
}

/**
 * Authors change their own notes; `isAdmin` (server managers) may change any.
 * @throws {NoteError}
 */
function assertMayChange(row, {
	actorId, isAdmin = false,
}) {
	if (row.authorId !== actorId && !isAdmin) {
		throw new NoteError('Only the author or a server manager can change this note.', 'forbidden');
	}
}

async function editNote(ctx, {
	guildId, id, actorId, isAdmin = false, content,
}) {
	const text = validateContent(content);
	const existing = await requireNote(ctx, guildId, id);
	assertMayChange(existing, {
		actorId,
		isAdmin,
	});
	const {
		decrypt, encrypt,
	} = codec(ctx);
	const row = await ctx.prisma.note.update({
		data: { content: encrypt(text) },
		where: { id: existing.id },
	});
	return present(row, decrypt);
}

async function deleteNote(ctx, {
	guildId, id, actorId, isAdmin = false,
}) {
	const existing = await requireNote(ctx, guildId, id);
	assertMayChange(existing, {
		actorId,
		isAdmin,
	});
	const { decrypt } = codec(ctx);
	await ctx.prisma.note.delete({ where: { id: existing.id } });
	return present(existing, decrypt);
}

module.exports = {
	MAX_LENGTH,
	NoteError,
	addNote,
	deleteNote,
	editNote,
	listTicketNotes,
	listUserNotes,
	requireNote,
	validateContent,
	validateScope,
};

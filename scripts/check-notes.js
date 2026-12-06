/**
 * Checks staff notes (`src/lib/notes.js`).
 *
 * The properties worth pinning: a note hangs off exactly one of a member and a
 * ticket; the text is stored encrypted and comes back decrypted; a note or a
 * ticket in another guild is "not found" rather than reachable by id; authors
 * change their own notes and only server managers change anyone else's.
 *
 * No database and no encryption key: the context carries an in-memory prisma
 * and a reversible stand-in for the codec.
 */
const assert = require('assert');
const path = require('path');

const N = require(path.join(__dirname, '..', 'src', 'lib', 'notes'));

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
const TICKET = '200000000000000001';
const MEMBER = '300000000000000001';
const STAFF = '400000000000000001';
const OTHER_STAFF = '400000000000000002';

/** An in-memory stand-in for the three prisma calls the library makes. */
function fakeContext() {
	const notes = [];
	const tickets = new Map([[TICKET, {
		createdById: MEMBER,
		guildId: GUILD,
	}]]);
	let nextId = 1;
	const clock = { now: new Date('2026-01-01T00:00:00Z') };
	const match = (row, where) => Object.entries(where).every(([k, v]) => row[k] === v);
	return {
		decrypt: s => s.replace(/^enc:/, ''),
		encrypt: s => `enc:${s}`,
		notes,
		prisma: {
			note: {
				create: async ({ data }) => {
					const row = {
						...data,
						createdAt: clock.now,
						id: nextId++,
						updatedAt: clock.now,
					};
					notes.push(row);
					return row;
				},
				delete: async ({ where }) => {
					notes.splice(notes.findIndex(n => n.id === where.id), 1);
				},
				findMany: async ({ where }) => notes.filter(n => match(n, where)).reverse(),
				findUnique: async ({ where }) => notes.find(n => n.id === where.id) ?? null,
				update: async ({
					data, where,
				}) => {
					const row = notes.find(n => n.id === where.id);
					Object.assign(row, data, { updatedAt: new Date(clock.now.getTime() + 60000) });
					return row;
				},
			},
			ticket: { findUnique: async ({ where }) => tickets.get(where.id) ?? null },
		},
	};
}

(async () => {
	console.log('\nStaff notes\n');

	await t('a note needs exactly one of a member and a ticket', () => {
		assert.throws(() => N.validateScope({}), /either a member or a ticket/);
		assert.throws(() => N.validateScope({
			ticketId: TICKET,
			userId: MEMBER,
		}), /either a member or a ticket/);
		assert.deepStrictEqual(N.validateScope({ userId: MEMBER }), {
			ticketId: null,
			userId: MEMBER,
		});
		assert.deepStrictEqual(N.validateScope({ ticketId: TICKET }), {
			ticketId: TICKET,
			userId: null,
		});
	});

	await t('ids that are not snowflakes are refused', () => {
		assert.throws(() => N.validateScope({ userId: 'abc' }), /not a valid ID/);
		assert.throws(() => N.validateScope({ ticketId: '1; DROP' }), /not a valid ID/);
	});

	await t('empty, blank and over-long notes are refused; others are trimmed', () => {
		assert.throws(() => N.validateContent(''), /empty/);
		assert.throws(() => N.validateContent('   \n '), /empty/);
		assert.throws(() => N.validateContent(undefined), /empty/);
		assert.throws(() => N.validateContent('x'.repeat(N.MAX_LENGTH + 1)), /at most/);
		assert.strictEqual(N.validateContent('  hello  '), 'hello');
		assert.strictEqual(N.validateContent('x'.repeat(N.MAX_LENGTH)).length, N.MAX_LENGTH);
	});

	await t('the text is stored encrypted and returned decrypted', async () => {
		const ctx = fakeContext();
		const note = await N.addNote(ctx, {
			authorId: STAFF,
			content: 'prefers email',
			guildId: GUILD,
			userId: MEMBER,
		});
		assert.strictEqual(note.content, 'prefers email');
		assert.strictEqual(ctx.notes[0].content, 'enc:prefers email');
		assert.strictEqual(note.userId, MEMBER);
		assert.strictEqual(note.ticketId, null);
	});

	await t('a ticket note needs a ticket of this guild', async () => {
		const ctx = fakeContext();
		await assert.rejects(
			N.addNote(ctx, {
				authorId: STAFF,
				content: 'x',
				guildId: OTHER_GUILD,
				ticketId: TICKET,
			}),
			e => e.code === 'not_found',
		);
		await assert.rejects(
			N.addNote(ctx, {
				authorId: STAFF,
				content: 'x',
				guildId: GUILD,
				ticketId: '200000000000000099',
			}),
			e => e.code === 'not_found',
		);
		assert.strictEqual(ctx.notes.length, 0);
	});

	await t('opening a ticket shows its notes and the notes on whoever opened it', async () => {
		const ctx = fakeContext();
		await N.addNote(ctx, {
			authorId: STAFF,
			content: 'on the member',
			guildId: GUILD,
			userId: MEMBER,
		});
		await N.addNote(ctx, {
			authorId: STAFF,
			content: 'on the ticket',
			guildId: GUILD,
			ticketId: TICKET,
		});
		await N.addNote(ctx, {
			authorId: STAFF,
			content: 'someone else',
			guildId: GUILD,
			userId: '300000000000000009',
		});
		const result = await N.listTicketNotes(ctx, {
			guildId: GUILD,
			ticketId: TICKET,
		});
		assert.deepStrictEqual(result.ticket.map(n => n.content), ['on the ticket']);
		assert.deepStrictEqual(result.user.map(n => n.content), ['on the member']);
		assert.strictEqual(result.userId, MEMBER);
	});

	await t('listing a ticket of another guild answers null', async () => {
		const ctx = fakeContext();
		assert.strictEqual(await N.listTicketNotes(ctx, {
			guildId: OTHER_GUILD,
			ticketId: TICKET,
		}), null);
	});

	await t('notes on a member are per guild', async () => {
		const ctx = fakeContext();
		await N.addNote(ctx, {
			authorId: STAFF,
			content: 'here',
			guildId: GUILD,
			userId: MEMBER,
		});
		assert.strictEqual((await N.listUserNotes(ctx, {
			guildId: OTHER_GUILD,
			userId: MEMBER,
		})).length, 0);
	});

	await t('an author edits their own note; the edit shows', async () => {
		const ctx = fakeContext();
		const { id } = await N.addNote(ctx, {
			authorId: STAFF,
			content: 'first',
			guildId: GUILD,
			userId: MEMBER,
		});
		const edited = await N.editNote(ctx, {
			actorId: STAFF,
			content: 'second',
			guildId: GUILD,
			id,
		});
		assert.strictEqual(edited.content, 'second');
		assert.strictEqual(edited.edited, true);
		assert.strictEqual(ctx.notes[0].content, 'enc:second');
	});

	await t('another staff member cannot change or delete it, a server manager can', async () => {
		const ctx = fakeContext();
		const { id } = await N.addNote(ctx, {
			authorId: STAFF,
			content: 'mine',
			guildId: GUILD,
			userId: MEMBER,
		});
		await assert.rejects(
			N.editNote(ctx, {
				actorId: OTHER_STAFF,
				content: 'x',
				guildId: GUILD,
				id,
			}),
			e => e.code === 'forbidden',
		);
		await assert.rejects(
			N.deleteNote(ctx, {
				actorId: OTHER_STAFF,
				guildId: GUILD,
				id,
			}),
			e => e.code === 'forbidden',
		);
		assert.strictEqual(ctx.notes.length, 1);
		await N.editNote(ctx, {
			actorId: OTHER_STAFF,
			content: 'moderated',
			guildId: GUILD,
			id,
			isAdmin: true,
		});
		await N.deleteNote(ctx, {
			actorId: OTHER_STAFF,
			guildId: GUILD,
			id,
			isAdmin: true,
		});
		assert.strictEqual(ctx.notes.length, 0);
	});

	await t('a note of another guild, or a made-up id, is not found', async () => {
		const ctx = fakeContext();
		const { id } = await N.addNote(ctx, {
			authorId: STAFF,
			content: 'mine',
			guildId: GUILD,
			userId: MEMBER,
		});
		for (const bad of [id, 999, 'abc', -1, 1.5]) {
			await assert.rejects(
				N.deleteNote(ctx, {
					actorId: STAFF,
					guildId: OTHER_GUILD,
					id: bad,
					isAdmin: true,
				}),
				e => e.code === 'not_found',
				`id ${bad}`,
			);
		}
		assert.strictEqual(ctx.notes.length, 1);
	});

	console.log(`\n${pass} passed\n`);
})();

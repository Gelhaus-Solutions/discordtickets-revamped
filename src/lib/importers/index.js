/**
 * Importers for other ticket bots. Each reads its source's export into the
 * normalised shape (`normalised.js`); `payload.js` turns that into rows.
 */
const discordchatexporter = require('./discordchatexporter');
const ticketsbot = require('./ticketsbot');

/** The source of an archive `importGuildFromArchive` reads, not one of these. */
const NATIVE = 'discord-tickets';

const SOURCES = {
	discordchatexporter: {
		archives: 1,
		read: discordchatexporter.read,
	},
	ticketsbot: {
		// The data archive, and the transcripts archive beside it.
		archives: 2,
		read: ticketsbot.read,
	},
};

/** @param {unknown} source */
const isForeignSource = source => typeof source === 'string' && Object.hasOwn(SOURCES, source);

module.exports = {
	NATIVE,
	SOURCES,
	isForeignSource,
};

/**
 * A member's own switch for direct messages from the bot.
 *
 * `guilds.disableDMs` turns DMs off for a server; `users.dmOptOut` is the
 * member's side, and holds in every server they share with the bot. A DM goes
 * out only when the server allows it and the member has not opted out. The
 * server's switch always wins: a member cannot opt in to a server that has
 * turned DMs off.
 *
 * A DM the member asked for (the transcript button on the closure message, a
 * ticket opened by messaging the bot) is a reply, not a notification, and does
 * not go through here.
 */

/**
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {string} userId
 * @returns {Promise<boolean>} true when the member has opted out
 */
async function isDmOptedOut(prisma, userId) {
	if (!userId) return false;
	const user = await prisma.user.findUnique({
		select: { dmOptOut: true },
		where: { id: userId },
	});
	return user?.dmOptOut === true;
}

/**
 * The user row may not exist yet, so this upserts.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {string} userId
 * @param {boolean} optOut
 */
async function setDmOptOut(prisma, userId, optOut) {
	await prisma.user.upsert({
		create: {
			dmOptOut: optOut,
			id: userId,
		},
		select: { id: true },
		update: { dmOptOut: optOut },
		where: { id: userId },
	});
}

module.exports = {
	isDmOptedOut,
	setDmOptOut,
};

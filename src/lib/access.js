'use strict';

const notFound = res => res.code(404).send({
	error: 'Not Found',
	message: 'The requested resource could not be found.',
	statusCode: 404,
});

const forbidden = res => res.code(403).send({
	error: 'Forbidden',
	message: 'You are not permitted for this action.',
	statusCode: 403,
});

/**
 * The one gate behind every dashboard hook in src/http.js: the guild exists and
 * is not banned, the requester is a member, and holds `permission`
 * (lib/permissions.js). `elevated` adds the OAuth scope the admin tree has
 * always required. Its dependencies are passed in so the order of the checks
 * can be tested without a server.
 *
 * @returns {(req: any, res: any, permission: string, elevated: boolean) => Promise<any>}
 * resolves to the reply when the request was refused, else undefined
 */
function createPermissionGate({
	client,
	fetchRequesterMember,
	getPermissions,
	isBrowserNavigation,
	isServiceToken,
	redirectToLogin,
}) {
	return async (req, res, permission, elevated) => {
		const guildId = req.params.guild;
		const guild = client.guilds.cache.get(guildId);
		if (!guild) return notFound(res);
		if (client.banned_guilds.has(guildId)) {
			return res.code(451).send({
				error: 'Unavailable For Legal Reasons',
				message: 'This guild has been banned for breaking the terms of service.',
				statusCode: 451,
			});
		}
		if (elevated && !isServiceToken(req.user) && !req.user.scopes?.includes('applications.commands.permissions.update')) {
			// The dashboard reads `elevate` and re-authenticates itself; a
			// browser navigation has no such handler, so send it round the
			// admin login flow directly.
			if (isBrowserNavigation(req)) return redirectToLogin(req, res, 'admin');
			return res.code(401).send({
				elevate: 'admin',
				error: 'Unauthorised',
				message: 'Extra scopes required; reauthenticate.',
				statusCode: 401,
			});
		}
		const guildMember = await fetchRequesterMember(req, res, guild);
		if (!guildMember) return res;
		if (!(await getPermissions(guildMember)).has(permission)) return forbidden(res);
	};
}

module.exports = { createPermissionGate };

const { NoteError } = require('./notes');
const { BlocklistError } = require('./blocklist');
const { TeamError } = require('./teams');

const STATUS = {
	conflict: [409, 'Conflict'],
	forbidden: [403, 'Forbidden'],
	invalid: [400, 'Bad Request'],
	not_found: [404, 'Not Found'],
};

/**
 * Answer a failed notes, blocklist or team call the way the rest of the API
 * answers: a status, and a message the dashboard can show as it is. Anything
 * that is not one of those three error types is not ours to describe and is
 * rethrown.
 *
 * @param {import('fastify').FastifyReply} res
 * @param {unknown} error
 */
function sendStaffToolsError(res, error) {
	if (!(error instanceof NoteError || error instanceof BlocklistError || error instanceof TeamError)) throw error;
	const [statusCode, name] = STATUS[error.code] ?? STATUS.invalid;
	return res.code(statusCode).send({
		error: name,
		message: error.message,
		statusCode,
	});
}

module.exports = { sendStaffToolsError };

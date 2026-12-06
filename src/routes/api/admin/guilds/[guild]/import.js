const {
	copyFile, unlink,
} = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const temporal = require('../../../../../lib/temporal');
const {
	SOURCES, isForeignSource,
} = require('../../../../../lib/importers');

function escapeHtml(str) {
	if (str === null || str === undefined) return '';
	return String(str)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#039;');
}

// put would be better but forms can only get or post
module.exports.post = fastify => ({
	/**
	 *
	 * @param {import('fastify').FastifyRequest} req
	 * @param {import('fastify').FastifyReply} res
	 */
	handler: async (req, res) => {
		/** @type {import('client')} */
		const client = req.routeOptions.config.client;
		const id = req.params.guild;
		const guild = client.guilds.cache.get(id);
		const member = await guild.members.fetch(req.user.id);

		// `?source=ticketsbot` reads another bot's export and adds to the server;
		// without it the upload is this bot's own archive, which replaces it.
		const { source } = req.query;
		if (source !== undefined && !isForeignSource(source)) {
			return res.code(400).send({
				error: 'Bad Request',
				message: `Unknown import source. Use one of: ${Object.keys(SOURCES).join(', ')}.`,
				statusCode: 400,
			});
		}

		client.log.info(`${member.user.username} is importing ${source ?? 'an archive'} to "${guild.name}"`);

		const zFiles = await req.saveRequestFiles({
			limits: {
				fields: 1,
				files: source ? SOURCES[source].archives : 1,
			},
		});
		if (!zFiles.length) {
			return res.code(400).send({
				error: 'Bad Request',
				message: 'No file was uploaded.',
				statusCode: 400,
			});
		}

		// Copy out of fastify's per-request temp dir so the archives outlive this
		// request and survive a bot restart while the durable workflow runs.
		const stamp = Date.now();
		const archivePaths = [];
		for (const [index, zFile] of zFiles.entries()) {
			const archivePath = join(tmpdir(), `tickets-import-${id}-${stamp}-${index}.zip`);
			await copyFile(zFile.filepath, archivePath);
			archivePaths.push(archivePath);
		}

		res.raw.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });

		const userLog = {
			error(string) {
				this.write('text-red-500 font-bold', 'text-red-700 dark:text-red-200', 'ERROR', string);
			},
			info(string) {
				this.write('text-cyan-500', 'text-cyan-700 dark:text-cyan-200', 'INFO', string);
			},
			success(string) {
				this.write('text-green-500', 'text-green-700 dark:text-green-200', 'SUCCESS', string);
			},
			warn(string) {
				this.write('text-orange-500', 'text-orange-700 dark:text-orange-200', 'WARN', string);
			},
			write(style1, style2, prefix, string) {
				// `string` may originate from caught Error objects whose messages
				// can include attacker-controlled values from the uploaded ZIP.
				// Escape both the prefix and the message before streaming HTML.
				const safeMessage = escapeHtml(string && string.message ? string.message : string);
				res.raw.write(`<p><span class="${escapeHtml(style1)}">[${escapeHtml(prefix)}]</span> <span class="${escapeHtml(style2)}">${safeMessage}</span></p>`);
			},
		};

		try {
			userLog.info('Starting the durable import workflow');
			// Per-guild workflow id (`import-<id>`): Temporal rejects a concurrent
			// import for the same guild.
			const handle = await temporal.startImportGuild({
				archivePath: archivePaths[0],
				extraArchivePaths: archivePaths.slice(1),
				guildId: id,
				requestedBy: req.user.id,
				source,
			});
			userLog.info('Importing settings, categories and tickets, this may take a while');
			// Nothing else is written while the workflow runs, and a reverse proxy
			// closes a response that stays silent past its read timeout (often 60
			// seconds), cutting this log off while the import carries on.
			let summary;
			const keepAlive = setInterval(() => {
				if (!res.raw.destroyed) res.raw.write('<!-- -->');
			}, 15_000);
			try {
				summary = await handle.result();
			} finally {
				clearInterval(keepAlive);
			}
			if (summary) {
				for (const warning of summary.warnings) userLog.warn(warning);
				userLog.info(`${summary.imported} tickets imported, ${summary.skipped} already here, ${summary.categories} categories added`);
			}
			userLog.success('(DONE) All data has been imported');
		} catch (error) {
			if (temporal.isWorkflowAlreadyStarted(error)) {
				userLog.error('An import is already running for this guild. Please wait for it to finish.');
			} else {
				client.log.error(error);
				userLog.error(error);
			}
		} finally {
			for (const archivePath of archivePaths) unlink(archivePath).catch(() => { });
			res.raw.end();
		}
	},
	onRequest: [fastify.authenticate, fastify.isAdmin],
});

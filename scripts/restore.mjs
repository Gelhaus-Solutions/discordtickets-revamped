import paths from './lib/paths.js';
import { program } from 'commander';
import fse from 'fs-extra';
import ora from 'ora';
import { PrismaClient } from '@prisma/client';
import dumpTables from './lib/dump.js';

paths.loadEnv();

program
	.requiredOption('-f, --file <path>', 'the path of the dump to import')
	.requiredOption('-y, --yes', 'yes, DELETE EVERYTHING in the database');

program.parse();

const options = program.opts();

let spinner = ora('Connecting').start();

// SQLite is no longer supported by this fork; the provider-specific branches
// that used to live here could not run at all (no SQLite Prisma client can be
// generated). Dumps from a SQLite install are still restorable: take them on
// the old instance and restore here. See MIGRATING.md.
const prisma = new PrismaClient();

spinner.succeed('Connected');

spinner = ora(`Reading ${options.file}`).start();
const dump = JSON.parse(await fse.promises.readFile(options.file, 'utf8'));
spinner.succeed(`Parsed ${options.file}`);

const {
	backupLinks, deletes, inserts, models,
} = dumpTables.restorePlan(prisma, dump);

spinner = ora('Importing').start();
const results = (await prisma.$transaction([...deletes, ...inserts])).slice(deletes.length);
for (const [idx, result] of results.entries()) spinner.succeed(`Imported ${result.count} into ${models[idx]}`);

if (backupLinks.length) {
	spinner = ora('Relinking backup categories').start();
	await prisma.$transaction(
		backupLinks.map(({
			id, backupCategoryId,
		}) =>
			prisma.category.update({
				data: { backupCategoryId },
				where: { id },
			}),
		),
	);
	spinner.succeed(`Relinked ${backupLinks.length} backup categories`);
}

process.exit(0);

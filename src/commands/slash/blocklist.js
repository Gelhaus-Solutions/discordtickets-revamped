const { SlashCommand } = require('@eartharoid/dbf');
const {
	ApplicationCommandOptionType,
	MessageFlags,
} = require('discord.js');
const ExtendedEmbedBuilder = require('../../lib/embed');
const { isStaff } = require('../../lib/users');
const { logAdminEvent } = require('../../lib/logging');
const {
	BlocklistError,
	MAX_REASON,
	addEntry,
	listEntries,
	removeTarget,
} = require('../../lib/blocklist');

const LIST_BUDGET = 3800;

module.exports = class BlocklistSlashCommand extends SlashCommand {
	constructor(client, options) {
		const name = 'blocklist';
		const t = key => client.i18n.getMessage(null, `commands.slash.${name}.${key}`) || key;
		const option = (key, type, extra = {}) => ({
			description: t(`options.${key}.description`),
			descriptionLocalizations: client.i18n.getAllMessages(`commands.slash.${name}.options.${key}.description`),
			name: key,
			nameLocalizations: client.i18n.getAllMessages(`commands.slash.${name}.options.${key}.name`),
			type,
			...extra,
		});
		const sub = (key, options = []) => ({
			description: t(`${key}.description`),
			descriptionLocalizations: client.i18n.getAllMessages(`commands.slash.${name}.${key}.description`),
			name: key,
			options,
			type: ApplicationCommandOptionType.Subcommand,
		});
		super(client, {
			...options,
			description: t('description'),
			descriptionLocalizations: client.i18n.getAllMessages(`commands.slash.${name}.description`),
			dmPermission: false,
			name,
			nameLocalizations: client.i18n.getAllMessages(`commands.slash.${name}.name`),
			options: [
				sub('add', [
					option('target', ApplicationCommandOptionType.Mentionable, { required: true }),
					option('reason', ApplicationCommandOptionType.String, { maxLength: MAX_REASON }),
					option('duration', ApplicationCommandOptionType.String, { maxLength: 20 }),
				]),
				sub('remove', [option('target', ApplicationCommandOptionType.Mentionable, { required: true })]),
				sub('list', [option('history', ApplicationCommandOptionType.Boolean)]),
			],
		});
	}

	/**
	 * @param {import("discord.js").ChatInputCommandInteraction} interaction
	 */
	async run(interaction) {
		/** @type {import("client")} */
		const client = this.client;

		await interaction.deferReply({ flags: MessageFlags.Ephemeral });

		const settings = await client.prisma.guild.findUnique({ where: { id: interaction.guild.id } });
		const getMessage = client.i18n.getLocale(settings.locale);
		const embed = (colour, title, description) => new ExtendedEmbedBuilder({
			iconURL: interaction.guild.iconURL(),
			text: settings.footer,
		})
			.setColor(colour)
			.setTitle(title)
			.setDescription(description);
		const fail = (title, description) => interaction.editReply({ embeds: [embed(settings.errorColour, title, description)] });

		if (!(await isStaff(interaction.guild, interaction.user.id))) {
			return await fail(
				getMessage('commands.slash.blocklist.not_staff.title'),
				getMessage('commands.slash.blocklist.not_staff.description'),
			);
		}

		const guildId = interaction.guild.id;
		const sub = interaction.options.getSubcommand();

		try {
			if (sub === 'list') {
				const entries = await listEntries(client, {
					guildId,
					history: interaction.options.getBoolean('history', false) ?? false,
				});
				if (entries.length === 0) {
					return await interaction.editReply({
						embeds: [embed(
							settings.primaryColour,
							getMessage('commands.slash.blocklist.list.empty.title'),
							getMessage('commands.slash.blocklist.list.empty.description'),
						)],
					});
				}
				const lines = [];
				let used = 0;
				for (const entry of entries) {
					const line = describeEntry(entry, getMessage);
					if (used + line.length > LIST_BUDGET) break;
					lines.push(line);
					used += line.length + 1;
				}
				return await interaction.editReply({
					embeds: [embed(
						settings.primaryColour,
						getMessage('commands.slash.blocklist.list.title'),
						lines.join('\n'),
					)],
				});
			}

			const target = interaction.options.getMentionable('target', true);
			// A role has a `members` collection; a member or user does not. The
			// type is only informational (the check matches the ID alone).
			const isRole = Boolean(target.members);
			const targetId = target.id;
			const reserved = targetId === interaction.user.id ||
				targetId === client.user.id ||
				targetId === guildId;
			const mention = isRole ? `<@&${targetId}>` : `<@${targetId}>`;

			if (sub === 'add') {
				if (reserved) {
					return await fail(
						getMessage('commands.slash.blocklist.invalid_target.title'),
						getMessage('commands.slash.blocklist.invalid_target.description'),
					);
				}
				const entry = await addEntry(client, {
					addedById: interaction.user.id,
					duration: interaction.options.getString('duration', false),
					guildId,
					reason: interaction.options.getString('reason', false),
					targetId,
					targetType: isRole ? 'ROLE' : 'USER',
				});
				logAdminEvent(client, {
					action: 'create',
					guildId,
					target: {
						id: targetId,
						type: 'blocklist',
					},
					userId: interaction.user.id,
				});
				return await interaction.editReply({
					embeds: [embed(
						settings.successColour,
						getMessage('commands.slash.blocklist.add.success.title'),
						entry.expiresAt
							? getMessage('commands.slash.blocklist.add.success.description_until', {
								target: mention,
								until: `<t:${Math.floor(entry.expiresAt.getTime() / 1000)}:f>`,
							})
							: getMessage('commands.slash.blocklist.add.success.description', { target: mention }),
					)],
				});
			}

			await removeTarget(client, {
				guildId,
				removedById: interaction.user.id,
				targetId,
			});
			logAdminEvent(client, {
				action: 'delete',
				guildId,
				target: {
					id: targetId,
					type: 'blocklist',
				},
				userId: interaction.user.id,
			});
			return await interaction.editReply({
				embeds: [embed(
					settings.successColour,
					getMessage('commands.slash.blocklist.remove.success.title'),
					getMessage('commands.slash.blocklist.remove.success.description', { target: mention }),
				)],
			});
		} catch (error) {
			if (!(error instanceof BlocklistError)) throw error;
			const key = error.code === 'conflict'
				? 'duplicate'
				: error.code === 'not_found'
					? 'not_found'
					: null;
			if (key) {
				return await fail(
					getMessage(`commands.slash.blocklist.${key}.title`),
					getMessage(`commands.slash.blocklist.${key}.description`),
				);
			}
			return await fail(getMessage('commands.slash.blocklist.invalid.title'), error.message);
		}
	}
};

/**
 * One line of the list. Rows migrated from the old array have no type, so they
 * show as the bare ID: whether it is a member or a role is not known.
 * Exported for the spec.
 */
function describeEntry(entry, getMessage) {
	const target = entry.targetType === 'ROLE'
		? `<@&${entry.targetId}>`
		: entry.targetType === 'USER'
			? `<@${entry.targetId}>`
			: `\`${entry.targetId}\``;
	const stamp = date => `<t:${Math.floor(date.getTime() / 1000)}:R>`;
	const status = entry.removedAt
		? ` (${entry.removedById
			? getMessage('commands.slash.blocklist.list.lifted_by', {
				by: `<@${entry.removedById}>`,
				when: stamp(entry.removedAt),
			})
			: getMessage('commands.slash.blocklist.list.lifted', { when: stamp(entry.removedAt) })})`
		: !entry.active
			? ` (${getMessage('commands.slash.blocklist.list.expired', { when: stamp(entry.expiresAt) })})`
			: entry.expiresAt
				? ` (${getMessage('commands.slash.blocklist.list.until', { when: stamp(entry.expiresAt) })})`
				: '';
	return getMessage('commands.slash.blocklist.list.line', {
		by: entry.addedById ? `<@${entry.addedById}>` : '?',
		reason: (entry.reason ? `: ${entry.reason}` : '') + status,
		target,
		when: stamp(entry.createdAt),
	});
}

module.exports.describeEntry = describeEntry;

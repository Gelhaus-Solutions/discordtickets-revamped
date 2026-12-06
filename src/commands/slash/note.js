const { SlashCommand } = require('@eartharoid/dbf');
const {
	ApplicationCommandOptionType,
	MessageFlags,
	PermissionsBitField,
} = require('discord.js');
const ExtendedEmbedBuilder = require('../../lib/embed');
const { isStaff } = require('../../lib/users');
const {
	MAX_LENGTH,
	NoteError,
	addNote,
	deleteNote,
	editNote,
	listTicketNotes,
	listUserNotes,
} = require('../../lib/notes');

// An embed description holds 4096 characters; leave room for the line breaks.
const LIST_BUDGET = 3800;

module.exports = class NoteSlashCommand extends SlashCommand {
	constructor(client, options) {
		const name = 'note';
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
					option('content', ApplicationCommandOptionType.String, {
						maxLength: MAX_LENGTH,
						required: true,
					}),
					option('member', ApplicationCommandOptionType.User),
				]),
				sub('list', [option('member', ApplicationCommandOptionType.User)]),
				sub('edit', [
					option('id', ApplicationCommandOptionType.Integer, {
						minValue: 1,
						required: true,
					}),
					option('content', ApplicationCommandOptionType.String, {
						maxLength: MAX_LENGTH,
						required: true,
					}),
				]),
				sub('delete', [
					option('id', ApplicationCommandOptionType.Integer, {
						minValue: 1,
						required: true,
					}),
				]),
			],
		});
	}

	/**
	 * @param {import("discord.js").ChatInputCommandInteraction} interaction
	 */
	async run(interaction) {
		/** @type {import("client")} */
		const client = this.client;

		// Notes are about people. Nothing here is ever public.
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
				getMessage('commands.slash.note.not_staff.title'),
				getMessage('commands.slash.note.not_staff.description'),
			);
		}

		const guildId = interaction.guild.id;
		const sub = interaction.options.getSubcommand();
		const member = interaction.options.getUser('member', false);
		const ticket = await client.prisma.ticket.findUnique({
			select: { id: true },
			where: { id: interaction.channel.id },
		});

		try {
			if (sub === 'add') {
				if (!member && !ticket) {
					return await fail(
						getMessage('commands.slash.note.not_ticket.title'),
						getMessage('commands.slash.note.not_ticket.description'),
					);
				}
				const note = await addNote(client, {
					authorId: interaction.user.id,
					content: interaction.options.getString('content', true),
					guildId,
					ticketId: member ? null : ticket.id,
					userId: member?.id ?? null,
				});
				return await interaction.editReply({
					embeds: [embed(
						settings.successColour,
						getMessage('commands.slash.note.add.success.title'),
						getMessage('commands.slash.note.add.success.description', { id: note.id }),
					)],
				});
			}

			if (sub === 'list') {
				if (!member && !ticket) {
					return await fail(
						getMessage('commands.slash.note.not_ticket.title'),
						getMessage('commands.slash.note.not_ticket.description'),
					);
				}
				const sections = [];
				if (member) {
					sections.push({
						notes: await listUserNotes(client, {
							guildId,
							userId: member.id,
						}),
						title: getMessage('commands.slash.note.list.member.title', { member: member.displayName ?? member.username }),
					});
				} else {
					const result = await listTicketNotes(client, {
						guildId,
						ticketId: ticket.id,
					});
					sections.push(
						{
							notes: result.ticket,
							title: getMessage('commands.slash.note.list.ticket.title'),
						},
						{
							notes: result.user,
							title: getMessage('commands.slash.note.list.ticket_member.title'),
						},
					);
				}
				return await interaction.editReply({
					embeds: sections.map(section => renderSection(section, {
						colour: settings.primaryColour,
						edited: getMessage('commands.slash.note.list.edited'),
						empty: getMessage('commands.slash.note.list.empty.description'),
						footer: settings.footer,
						iconURL: interaction.guild.iconURL(),
					})),
				});
			}

			// Edit and delete: the author's own, or any for those who manage the server.
			const isAdmin = client.supers.includes(interaction.user.id) ||
				interaction.member.permissions.has(PermissionsBitField.Flags.ManageGuild);
			const id = interaction.options.getInteger('id', true);
			if (sub === 'edit') {
				const note = await editNote(client, {
					actorId: interaction.user.id,
					content: interaction.options.getString('content', true),
					guildId,
					id,
					isAdmin,
				});
				return await interaction.editReply({
					embeds: [embed(
						settings.successColour,
						getMessage('commands.slash.note.edit.success.title'),
						getMessage('commands.slash.note.edit.success.description', { id: note.id }),
					)],
				});
			}
			const note = await deleteNote(client, {
				actorId: interaction.user.id,
				guildId,
				id,
				isAdmin,
			});
			return await interaction.editReply({
				embeds: [embed(
					settings.successColour,
					getMessage('commands.slash.note.delete.success.title'),
					getMessage('commands.slash.note.delete.success.description', { id: note.id }),
				)],
			});
		} catch (error) {
			if (!(error instanceof NoteError)) throw error;
			return await fail(getMessage('commands.slash.note.error.title'), error.message);
		}
	}
};

/**
 * One embed of notes, newest first, cut at what an embed can hold.
 * Exported for the spec.
 */
function renderSection({
	notes, title,
}, {
	colour, edited, empty, footer, iconURL,
}) {
	const lines = [];
	let used = 0;
	for (const note of notes) {
		const when = `<t:${Math.floor(note.createdAt.getTime() / 1000)}:R>`;
		const line = `**#${note.id}** <@${note.authorId}> ${when}${note.edited ? ` ${edited}` : ''}\n${note.content}`;
		if (used + line.length > LIST_BUDGET) break;
		lines.push(line);
		used += line.length + 2;
	}
	return new ExtendedEmbedBuilder({
		iconURL,
		text: footer,
	})
		.setColor(colour)
		.setTitle(title)
		.setDescription(lines.length > 0 ? lines.join('\n\n') : empty);
}

module.exports.renderSection = renderSection;

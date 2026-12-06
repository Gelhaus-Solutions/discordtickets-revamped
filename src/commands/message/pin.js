const { MessageCommand } = require('@eartharoid/dbf');
const ExtendedEmbedBuilder = require('../../lib/embed');
const { footerFor } = require('../../lib/footer');
const { MessageFlags } = require('discord.js');

module.exports = class PinMessageCommand extends MessageCommand {
	constructor(client, options) {
		const nameLocalizations = {};
		client.i18n.locales.forEach(l => (nameLocalizations[l] = client.i18n.getMessage(l, 'commands.message.pin.name')));

		super(client, {
			...options,
			dmPermission: false,
			name: nameLocalizations['en-GB'],
			nameLocalizations,
		});
	}

	/**
	 * @param {import("discord.js").MessageContextMenuCommandInteraction} interaction
	 */
	async run(interaction) {
		/** @type {import("client")} */
		const client = this.client;

		await interaction.deferReply({ flags: MessageFlags.Ephemeral });
		const ticket = await client.prisma.ticket.findUnique({
			include: { guild: true },
			where: { id: interaction.channel.id },
		});

		if (!ticket) {
			const settings = await client.prisma.guild.findUnique({ where: { id: interaction.guild.id } });
			const getMessage = client.i18n.getLocale(settings.locale);
			return await interaction.editReply({
				embeds: [
					new ExtendedEmbedBuilder(footerFor(interaction.guild, settings))
						.setColor(settings.errorColour)
						.setTitle(getMessage('commands.message.pin.not_ticket.title'))
						.setDescription(getMessage('commands.message.pin.not_ticket.description')),
				],
			});
		}

		const getMessage = client.i18n.getLocale(ticket.guild.locale);

		if (!interaction.targetMessage.pinnable) {
			return await interaction.editReply({
				embeds: [
					new ExtendedEmbedBuilder(footerFor(interaction.guild, ticket.guild))
						.setColor(ticket.guild.errorColour)
						.setTitle(getMessage('commands.message.pin.not_pinnable.title'))
						.setDescription(getMessage('commands.message.pin.not_pinnable.description')),
				],
			});
		}

		await interaction.targetMessage.pin();
		return await interaction.editReply({
			embeds: [
				new ExtendedEmbedBuilder(footerFor(interaction.guild, ticket.guild))
					.setColor(ticket.guild.successColour)
					.setTitle(getMessage('commands.message.pin.pinned.title'))
					.setDescription(getMessage('commands.message.pin.pinned.description')),
			],
		});
	}
};

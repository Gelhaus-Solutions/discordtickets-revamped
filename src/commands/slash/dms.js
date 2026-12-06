const { SlashCommand } = require('@eartharoid/dbf');
const {
	ApplicationCommandOptionType,
	MessageFlags,
} = require('discord.js');
const ExtendedEmbedBuilder = require('../../lib/embed');
const { setDmOptOut } = require('../../lib/dm-preference');

module.exports = class DmsSlashCommand extends SlashCommand {
	constructor(client, options) {
		const name = 'dms';
		super(client, {
			...options,
			description: client.i18n.getMessage(null, `commands.slash.${name}.description`) || 'Choose whether the bot may send you direct messages',
			descriptionLocalizations: client.i18n.getAllMessages(`commands.slash.${name}.description`),
			// The preference is the member's, not a server's, so it can be set
			// from the bot's DMs as well.
			dmPermission: true,
			name,
			nameLocalizations: client.i18n.getAllMessages(`commands.slash.${name}.name`),
			options: [
				{
					name: 'receive',
					required: true,
					type: ApplicationCommandOptionType.Boolean,
				},
			].map(option => {
				option.descriptionLocalizations = client.i18n.getAllMessages(`commands.slash.${name}.options.${option.name}.description`);
				option.description = option.descriptionLocalizations['en-GB'] || client.i18n.getMessage(null, `commands.slash.${name}.options.${option.name}.description`) || 'No description';
				option.nameLocalizations = client.i18n.getAllMessages(`commands.slash.${name}.options.${option.name}.name`);
				return option;
			}),
		});
	}

	/**
	 * @param {import("discord.js").ChatInputCommandInteraction} interaction
	 */
	async run(interaction) {
		/** @type {import("client")} */
		const client = this.client;

		await interaction.deferReply({ flags: MessageFlags.Ephemeral });

		const settings = interaction.guildId
			? await client.prisma.guild.findUnique({ where: { id: interaction.guildId } })
			: null;
		const getMessage = client.i18n.getLocale(settings?.locale ?? client.i18n.locales.find(l => l === interaction.locale));
		const receive = interaction.options.getBoolean('receive', true);

		await setDmOptOut(client.prisma, interaction.user.id, !receive);

		const key = receive ? 'on' : 'off';
		const embed = new ExtendedEmbedBuilder(settings
			? {
				iconURL: interaction.guild.iconURL(),
				text: settings.footer,
			}
			: {})
			.setColor(settings?.primaryColour ?? 'Blue')
			.setTitle(getMessage(`commands.slash.dms.response.${key}.title`))
			.setDescription(getMessage(`commands.slash.dms.response.${key}.description`));

		await interaction.editReply({ embeds: [embed] });
	}
};

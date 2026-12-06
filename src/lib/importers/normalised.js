/**
 * What every importer reads its source into.
 *
 * @typedef {object} NormalisedMessage
 * @property {string} id snowflake
 * @property {string} authorId snowflake
 * @property {string} content
 * @property {Date} createdAt
 * @property {object[]} [attachments] Discord API attachment objects
 * @property {object[]} [embeds] Discord API embed objects
 *
 * @typedef {object} NormalisedUser
 * @property {string} id snowflake
 * @property {string} [username]
 * @property {string|null} [avatar] avatar hash
 * @property {boolean} [bot]
 *
 * @typedef {object} NormalisedTicket
 * @property {string} channelId snowflake; becomes the ticket's id
 * @property {number} sourceNumber the number the source bot gave it
 * @property {string} createdById snowflake
 * @property {Date} createdAt
 * @property {Date} closedAt a ticket still open in the source is imported closed
 * @property {Date|null} [firstResponseAt]
 * @property {string|null} [claimedById]
 * @property {string|null} [closedById]
 * @property {string|null} [closedReason]
 * @property {string|null} [topic]
 * @property {number|null} [rating] 1 to 5
 * @property {string|null} [categoryKey] key into `NormalisedArchive.categories`
 * @property {string|null} [openingMessageId]
 * @property {NormalisedUser[]} users
 * @property {NormalisedMessage[]} messages oldest first
 *
 * @typedef {object} NormalisedCategory
 * @property {string} key
 * @property {string} name
 * @property {string} [description]
 * @property {string} [emoji]
 * @property {string} [openingMessage]
 * @property {string} [discordCategory] snowflake in the source server
 *
 * @typedef {object} NormalisedArchive
 * @property {string} source
 * @property {NormalisedCategory[]} categories
 * @property {NormalisedTicket[]} tickets
 * @property {string[]} warnings things in the source that were left out
 */

module.exports = {};

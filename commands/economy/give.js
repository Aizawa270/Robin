'use strict';

const {
  resolveTargetUser
} = require('../../handlers/economyHelpers');

const {
  transferCash,
  parseAmount,
  buildEmbed,
  formatMoney
} = require('../../handlers/economyExtras');

module.exports = {
  name: 'give',
  aliases: [],
  description: 'Give Crowns to another server member.',

  async execute(first, second, third) {
    // Supports both execute(client, message, args)
    // and execute(message, args, client).
    const message = first?.guild && first?.author
      ? first
      : second;

    const args = first?.guild && first?.author
      ? second
      : third;

    const client = message?.client ||
      (first?.guild ? third : first);

    if (!message?.guild) return;

    if (!Array.isArray(args) || !args[0] || !args[1]) {
      return message.reply({
        embeds: [
          buildEmbed(message, {
            title: 'Invalid Usage',
            description:
              'Usage: `$give @user amount`\n' +
              'Example: `$give @user 500000`'
          })
        ]
      });
    }

    // Resolve recipient
    const targetUser = await resolveTargetUser(
      client,
      message,
      args[0]
    );

    if (!targetUser) {
      return message.reply({
        embeds: [
          buildEmbed(message, {
            title: 'User Not Found',
            description: 'I could not find that user.'
          })
        ]
      });
    }

    // Prevent self-transfer
    if (targetUser.id === message.author.id) {
      return message.reply({
        embeds: [
          buildEmbed(message, {
            title: 'Invalid Transfer',
            description: 'You cannot give Crowns to yourself.'
          })
        ]
      });
    }

    // Prevent bot transfers
    if (targetUser.bot) {
      return message.reply({
        embeds: [
          buildEmbed(message, {
            title: 'Invalid Transfer',
            description: 'You cannot give Crowns to a bot.'
          })
        ]
      });
    }

    // Recipient must be in this server
    const targetMember = await message.guild.members
      .fetch(targetUser.id)
      .catch(() => null);

    if (!targetMember) {
      return message.reply({
        embeds: [
          buildEmbed(message, {
            title: 'Invalid Recipient',
            description: 'That user is not a member of this server.'
          })
        ]
      });
    }

    // Parse amount
    const parsed = parseAmount(args[1]);

    if (!parsed.ok) {
      return message.reply({
        embeds: [
          buildEmbed(message, {
            title: 'Invalid Amount',
            description: 'Please provide a valid positive Crown amount.'
          })
        ]
      });
    }

    // Execute transfer
    let result;

    try {
      result = transferCash(
        message.guild.id,
        message.author.id,
        targetUser.id,
        parsed.amount
      );
    } catch (error) {
      console.error('[Give] Transfer error:', error);

      return message.reply({
        embeds: [
          buildEmbed(message, {
            title: 'Transfer Failed',
            description: 'Something went wrong while processing the transfer.'
          })
        ]
      });
    }

    // Daily recipient limit
    if (!result.ok && result.code === 'recipient_daily_limit') {
      return message.reply({
        embeds: [
          buildEmbed(message, {
            title: 'Daily Recipient Limit Reached',
            description:
              `You can give this member a maximum of **${formatMoney(client, result.limit)}** ` +
              'within any rolling 24-hour period.\n\n' +
              `Already sent: **${formatMoney(client, result.sent)}**\n` +
              `Remaining allowance: **${formatMoney(client, result.remaining)}**`
          })
        ]
      });
    }

    // Total sender limit
    if (!result.ok && result.code === 'sender_three_day_limit') {
      return message.reply({
        embeds: [
          buildEmbed(message, {
            title: '3-Day Sending Limit Reached',
            description:
              `You can give a maximum of **${formatMoney(client, result.limit)}** ` +
              'across all members within any rolling 72-hour period.\n\n' +
              `Already sent: **${formatMoney(client, result.sent)}**\n` +
              `Remaining allowance: **${formatMoney(client, result.remaining)}**`
          })
        ]
      });
    }

    // Insufficient balance
    if (!result.ok && result.code === 'insufficient_wallet') {
      return message.reply({
        embeds: [
          buildEmbed(message, {
            title: 'Insufficient Crowns',
            description:
              `You do not have enough Crowns.\n\n` +
              `Your balance: **${formatMoney(client, result.wallet)}**`
          })
        ]
      });
    }

    // Other transfer errors
    if (!result.ok) {
      const descriptions = {
        self_transfer: 'You cannot give Crowns to yourself.',
        invalid_amount: 'Please provide a valid amount.'
      };

      return message.reply({
        embeds: [
          buildEmbed(message, {
            title: 'Transfer Failed',
            description:
              descriptions[result.code] ||
              'The transfer could not be completed.'
          })
        ]
      });
    }

    // Successful transfer
    return message.reply({
      embeds: [
        buildEmbed(message, {
          title: 'Transfer Successful',
          description:
            `You gave **${formatMoney(client, result.amount)}** to ${targetUser}.\n\n` +
            `Your remaining balance: **${formatMoney(client, result.senderBalance)}**`
        })
      ]
    });
  }
};
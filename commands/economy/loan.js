'use strict';

const { EmbedBuilder, PermissionsBitField } = require('discord.js');
const loanHandler = require('../../handlers/loanHandler');
const economy = require('../../handlers/economy');
const DEFAULT_COLOR = '#5b0000';
const ERROR_COLOR = '#9b2c2c';
const WARNING_COLOR = '#b7791f';
const SUCCESS_COLOR = '#2f855a';

function makeEmbed(title, description, color = DEFAULT_COLOR) {
  return new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setDescription(description)
    .setTimestamp();
}

function canConfigure(client, message) {
  let config = null;
  try { config = require('../../config'); } catch {}
  const owners = new Set([
    ...(config?.ownerId ? [String(config.ownerId)] : []),
    ...(Array.isArray(config?.ownerIds) ? config.ownerIds.map(String) : []),
    ...(client?.ownerId ? [String(client.ownerId)] : []),
    ...(Array.isArray(client?.ownerIds) ? client.ownerIds.map(String) : []),
    ...(process.env.OWNER_ID ? [String(process.env.OWNER_ID)] : []),
  ]);

  return Boolean(
    message.guild && message.member && (
      message.guild.ownerId === message.author.id ||
      message.member.permissions?.has(PermissionsBitField.Flags.ManageGuild) ||
      owners.has(String(message.author.id))
    )
  );
}

async function resolveMemberId(client, message, raw) {
  return loanHandler.resolveTargetId(client, message, raw, true);
}

async function resolveLogChannel(client, message, raw) {
  const mentioned = message.mentions.channels.first();
  if (mentioned) {
    return String(mentioned.guildId) === String(message.guild.id) && mentioned.isTextBased?.()
      ? mentioned
      : null;
  }

  const query = String(raw || '').trim();
  const id = query.match(/^<#(\d{15,20})>$/)?.[1] || (/^\d{15,20}$/.test(query) ? query : null);
  if (!id) return null;

  const channel = await client.channels.fetch(id).catch(() => null);
  if (!channel || String(channel.guildId) !== String(message.guild.id) || !channel.isTextBased?.()) return null;
  return channel;
}

function helpEmbed(prefix) {
  return makeEmbed('Loan Commands', [
    `\`${prefix}loan @user <amount> [interest%]\``,
    `\`${prefix}loan repay @lender <amount>\``,
    `\`${prefix}loan history [user/ID]\``,
    `\`${prefix}loan logsetup #channel/ID\``,
  ].join('\n'));
}

module.exports = {
  name: 'loan',
  aliases: ['loans'],
  category: 'economy',
  description: 'Lend, repay, and view loan history.',
  usage: 'loan @user <amount> [interest%] | loan repay @user <amount> | loan history [user] | loan logsetup #channel/ID',
  requiresEconomyRegistration: true,

  async execute(client, message, args) {
    if (!message.guild) {
      return message.reply({ embeds: [makeEmbed('Server Only', 'This command can only be used in a server.', ERROR_COLOR)] });
    }

    const prefix = message.prefix || client.getPrefix?.(message.guild.id) || '$';
    const sub = String(args[0] || '').toLowerCase();

    if (!sub || sub === 'help') {
      return message.reply({ embeds: [helpEmbed(prefix)] });
    }

    if (sub === 'logsetup') {
      if (!canConfigure(client, message)) {
        return message.reply({ embeds: [makeEmbed('Access Denied', 'You cannot configure the loan log channel.', ERROR_COLOR)] });
      }

      const option = String(args[1] || '').toLowerCase();
      if (option === 'off') {
        loanHandler.removeLoanSettings(message.guild.id);
        return message.reply({ embeds: [makeEmbed('Loan Logs Disabled', 'Loan logs are now disabled. Existing loans and repayments will continue.') ] });
      }

      const channel = await resolveLogChannel(client, message, args[1]);
      if (!channel) {
        return message.reply({
          embeds: [makeEmbed('Loan Log Setup', `Use \`${prefix}loan logsetup #channel\` or \`${prefix}loan logsetup CHANNEL_ID\`.` , WARNING_COLOR)],
        });
      }

      loanHandler.setLoanSettings(message.guild.id, channel.id, message.author.id);
      return message.reply({
        embeds: [makeEmbed('Loan Logs Set', `Loan logs will be posted in ${channel}.`)],
      });
    }

    if (sub === 'history') {
      const rawTarget = args.slice(1).join(' ').trim();
      let targetId = message.author.id;
      if (rawTarget) {
        targetId = await resolveMemberId(client, message, rawTarget);
        if (!targetId) {
          const directId = rawTarget.match(/^<@!?([0-9]{15,20})>$/)?.[1] || (/^[0-9]{15,20}$/.test(rawTarget) ? rawTarget : null);
          if (!directId) {
            return message.reply({ embeds: [makeEmbed('User Not Found', 'Mention a server member or provide their user ID.', ERROR_COLOR)] });
          }
          targetId = directId;
        }
      }

      const data = loanHandler.getHistoryPage(message.guild.id, targetId, 0);
      return message.reply({
        embeds: [loanHandler.buildHistoryEmbed(targetId, data)],
        components: loanHandler.historyButtons(message.author.id, targetId, data.page, data.pages),
        allowedMentions: { parse: [] },
      });
    }

    if (sub === 'repay') {
      const lenderRaw = args[1];
      const amount = loanHandler.parseAmount(args[2]);
      if (!lenderRaw || !amount) {
        return message.reply({ embeds: [makeEmbed('Invalid Usage', `Use \`${prefix}loan repay @lender <amount>\`.`, WARNING_COLOR)] });
      }

      const lenderId = await resolveMemberId(client, message, lenderRaw);
      if (!lenderId) {
        return message.reply({ embeds: [makeEmbed('User Not Found', 'I could not find that lender in this server.', ERROR_COLOR)] });
      }

      await loanHandler.processOverdueLoans(client).catch(error => console.error('[Loans] Could not process overdue loans:', error));
      const result = loanHandler.repayLoan(message.guild.id, message.author.id, lenderId, amount);
      if (!result.ok) {
        return message.reply({ embeds: [makeEmbed('Repayment Failed', result.message, WARNING_COLOR)] });
      }

      const remaining = Math.max(0, Number(result.loan.total_due) - Number(result.loan.total_paid));
      const embed = makeEmbed(
        result.completed ? 'Loan Repaid' : 'Payment Received',
        `Loan #${result.loan.id} · ${loanHandler.money(result.amount)}`,
        result.completed ? SUCCESS_COLOR : DEFAULT_COLOR
      );
      if (!result.completed) embed.addFields({ name: 'Remaining', value: loanHandler.money(remaining), inline: true });
      await message.reply({ embeds: [embed], allowedMentions: { parse: [] } });
      await loanHandler.updateLoanMessage(client, result.loan);
      return;
    }

    const borrowerId = await resolveMemberId(client, message, args[0]);
    const principal = loanHandler.parseAmount(args[1]);
    const rate = args[2] === undefined ? 0 : loanHandler.parseInterest(args[2]);

    if (!borrowerId || !principal || rate === null) {
      return message.reply({
        embeds: [makeEmbed(
          'Invalid Loan',
          `Use \`${prefix}loan @user <amount> [interest%]\`.\nExample: \`${prefix}loan @user 800k\``,
          WARNING_COLOR
        )],
      });
    }

    if (borrowerId === message.author.id) {
      return message.reply({ embeds: [makeEmbed('Invalid Member', 'You cannot lend Crowns to yourself.', ERROR_COLOR)] });
    }
    if (economy.getBalance(message.guild.id, message.author.id) < principal) {
      return message.reply({ embeds: [makeEmbed('Insufficient Funds', `You need ${loanHandler.money(principal)} in your wallet.`, ERROR_COLOR)] });
    }

    const result = await loanHandler.createLoan(client, message, borrowerId, principal, rate);
    if (!result.ok) {
      return message.reply({ embeds: [makeEmbed('Loan Failed', result.message, WARNING_COLOR)] });
    }

    const loan = result.loan;
    const dueTs = Math.floor(Number(loan.due_at) / 1000);
    const embed = makeEmbed(`Loan #${loan.id} Created`, `<@${borrowerId}> received ${loanHandler.money(loan.principal)}.`);
    embed.addFields(
      { name: 'Total Due', value: loanHandler.money(loan.total_due), inline: true },
      { name: 'Deadline', value: `<t:${dueTs}:F>`, inline: true }
    );
    if (Number(loan.interest_amount) > 0) {
      embed.addFields({ name: 'Interest', value: `${Number(loan.interest_rate)}% · ${loanHandler.money(loan.interest_amount)}`, inline: true });
    }
    if (!result.logPosted) {
      embed.setFooter({ text: 'Loan issued, but the log message could not be posted. Check bot channel permissions.' });
    }

    return message.reply({ embeds: [embed], allowedMentions: { parse: [] } });
  },
};

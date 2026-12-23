'use strict';

const { EmbedBuilder, PermissionsBitField } = require('discord.js');
const loanHandler = require('../../handlers/loanHandler');
const economy = require('../../handlers/economy');
const DEFAULT_COLOR = '#5b0000';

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
  const id = await loanHandler.resolveTargetId?.(client, message, raw, true);
  if (id) return id;

  const query = String(raw || '').trim();
  const mention = query.match(/^<@!?(\d{15,20})>$/);
  const direct = mention?.[1] || (/^\d{15,20}$/.test(query) ? query : null);
  if (direct) {
    const member = await message.guild.members.fetch(direct).catch(() => null);
    return member?.id || null;
  }
  if (typeof message.resolveUser === 'function') {
    const user = await message.resolveUser(query).catch(() => null);
    if (user) {
      const member = await message.guild.members.fetch(user.id).catch(() => null);
      return member?.id || null;
    }
  }
  const matches = await message.guild.members.search({ query, limit: 10 }).catch(() => null);
  if (matches?.size) {
    const lower = query.toLowerCase();
    const match = matches.find(member =>
      member.user.username?.toLowerCase() === lower ||
      member.user.globalName?.toLowerCase() === lower ||
      member.displayName?.toLowerCase() === lower ||
      member.user.tag?.toLowerCase() === lower
    );
    return match?.id || null;
  }
  return null;
}

function helpEmbed(prefix) {
  return makeEmbed(
    'Loan System',
    [
      `\`${prefix}loan @user <amount> <interest%>\` — Request a loan approval.`,
      `\`${prefix}loan repay @lender <amount>\` — Make an installment payment.`,
      `\`${prefix}loan history [user/ID]\` — View loan history.` ,
      `\`${prefix}loan setup #channel @reviewer-role\` — Configure approval reviews.`,
      '',
      'Loans have a five-day repayment period. Interest must be between 1% and 100%. Borrowers can have only one active loan at a time.',
    ].join('\n')
  );
}

module.exports = {
  name: 'loan',
  aliases: ['loans'],
  category: 'economy',
  description: 'Request, repay, and review loan history.',
  usage: 'loan @user <amount> <interest%> | loan repay @user <amount> | loan history [user]',
  requiresEconomyRegistration: true,

  async execute(client, message, args) {
    if (!message.guild) {
      return message.reply({ embeds: [makeEmbed('Server Only', 'The loan system can only be used inside a server.', '#9b2c2c')] });
    }

    const prefix = message.prefix || client.getPrefix?.(message.guild.id) || '$';
    const sub = String(args[0] || '').toLowerCase();

    if (!sub || sub === 'help') {
      return message.reply({ embeds: [helpEmbed(prefix)] });
    }

    if (sub === 'setup') {
      if (!canConfigure(client, message)) {
        return message.reply({ embeds: [makeEmbed('Access Denied', 'Only the server owner, a server manager, or the bot owner can configure loan approvals.', '#9b2c2c')] });
      }

      const option = String(args[1] || '').toLowerCase();
      if (option === 'off') {
        loanHandler.removeLoanSettings(message.guild.id);
        return message.reply({ embeds: [makeEmbed('Loan Setup Disabled', 'New loan requests are now disabled for this server. Existing active loans and repayments will continue to work.')] });
      }

      const channel = message.mentions.channels.first();
      const role = message.mentions.roles.first();
      if (!channel || !role || !channel.isTextBased?.()) {
        return message.reply({
          embeds: [makeEmbed(
            'Loan Setup',
            `Usage: \`${prefix}loan setup #request-channel @reviewer-role\`\n\nThe channel is where approval requests will be posted. Members with the selected role can accept or deny requests. Server managers and the bot owner can also review them.`
          )],
        });
      }

      loanHandler.setLoanSettings(message.guild.id, channel.id, role.id, message.author.id);
      return message.reply({
        embeds: [makeEmbed(
          'Loan Setup Saved',
          `Approval requests will be posted in ${channel}.\nAuthorized reviewers: ${role}, server managers, the server owner, and the bot owner.`
        )],
      });
    }

    if (sub === 'history') {
      const rawTarget = args.slice(1).join(' ').trim();
      let targetId = message.author.id;
      if (rawTarget) {
        targetId = await resolveMemberId(client, message, rawTarget);
        if (!targetId) {
          const directId = rawTarget.match(/^<@!?(\d{15,20})>$/)?.[1] || (/^\d{15,20}$/.test(rawTarget) ? rawTarget : null);
          if (!directId) {
            return message.reply({ embeds: [makeEmbed('User Not Found', 'I could not resolve that username. Try mentioning the member or using their user ID.', '#9b2c2c')] });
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
        return message.reply({ embeds: [makeEmbed('Invalid Usage', `Use \`${prefix}loan repay @lender <amount>\`. You can make multiple installments within the five-day repayment period.`, '#b7791f')] });
      }
      const lenderId = await resolveMemberId(client, message, lenderRaw);
      if (!lenderId) {
        return message.reply({ embeds: [makeEmbed('User Not Found', 'I could not find that lender in this server.', '#9b2c2c')] });
      }

      await loanHandler.processOverdueLoans(client).catch(error => console.error('[Loans] Could not process overdue loans:', error));
      const result = loanHandler.repayLoan(message.guild.id, message.author.id, lenderId, amount);
      if (!result.ok) {
        return message.reply({ embeds: [makeEmbed('Repayment Not Processed', result.message, '#b7791f')] });
      }

      const remaining = Math.max(0, Number(result.loan.total_due) - Number(result.loan.total_paid));
      const embed = makeEmbed(
        result.completed ? 'Loan Fully Repaid' : 'Installment Received',
        result.completed
          ? `Your loan from <@${lenderId}> has been fully repaid. The final installment was ${loanHandler.money(result.amount)}.`
          : `Your installment of ${loanHandler.money(result.amount)} was sent to <@${lenderId}>.\n\n**Remaining repayment:** ${loanHandler.money(remaining)}\n\n${progressText(result.loan.total_paid, result.loan.total_due)}`,
        result.completed ? '#2f855a' : DEFAULT_COLOR
      );
      await message.reply({ embeds: [embed], allowedMentions: { parse: [] } });

      const announcedLoan = result.loan;
      const row = announcedLoan.review_channel_id && announcedLoan.review_message_id
        ? await fetchAnnouncement(client, announcedLoan.review_channel_id, announcedLoan.review_message_id)
        : null;
      if (row) {
        await row.edit({ embeds: [loanHandler.buildLoanEmbed(announcedLoan)], components: [] }).catch(() => {});
      }
      return;
    }

    const borrowerId = await resolveMemberId(client, message, args[0]);
    const principal = loanHandler.parseAmount(args[1]);
    const rate = loanHandler.parseInterest(args[2]);
    if (!borrowerId || !principal || rate === null) {
      return message.reply({
        embeds: [makeEmbed(
          'Invalid Loan Request',
          `Use \`${prefix}loan @user <amount> <interest%>\`.\nExample: \`${prefix}loan @user 800k 12.5\`\n\nInterest must be from 1% to 100%, including decimals.`,
          '#b7791f'
        )],
      });
    }

    if (borrowerId === message.author.id) {
      return message.reply({ embeds: [makeEmbed('Invalid Borrower', 'You cannot request a loan to yourself.', '#9b2c2c')] });
    }
    if (economy.getBalance(message.guild.id, message.author.id) < principal) {
      return message.reply({ embeds: [makeEmbed('Insufficient Funds', `You need at least ${loanHandler.money(principal)} in your wallet to request this loan.`, '#9b2c2c')] });
    }

    const result = await loanHandler.createLoanRequest(client, message, borrowerId, principal, rate);
    if (!result.ok) {
      return message.reply({ embeds: [makeEmbed('Loan Request Not Sent', result.message, '#b7791f')] });
    }
    return message.reply({
      embeds: [makeEmbed(
        'Loan Request Sent',
        `Your request to lend ${loanHandler.money(principal)} to <@${borrowerId}> at **${rate}% interest** has been posted for review.\n\nNo Crowns have been transferred yet. The lender will be charged only if the request is approved.`,
      )],
      allowedMentions: { parse: [] },
    });
  },
};

function progressText(paid, total) {
  const pct = total > 0 ? Math.max(0, Math.min(1, Number(paid) / Number(total))) : 0;
  const width = 14;
  const filled = Math.round(pct * width);
  return `\`${'█'.repeat(filled)}${'░'.repeat(width - filled)}\` **${(pct * 100).toFixed(1)}%**`;
}

async function fetchAnnouncement(client, channelId, messageId) {
  try {
    const channel = await client.channels.fetch(String(channelId));
    if (!channel?.isTextBased?.() || typeof channel.messages?.fetch !== 'function') return null;
    return await channel.messages.fetch(String(messageId));
  } catch {
    return null;
  }
}

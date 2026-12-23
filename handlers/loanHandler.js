'use strict';

const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionsBitField } = require('discord.js');
const economy = require('../economy');

const db = economy.db;
const DAY_MS = 24 * 60 * 60 * 1000;
const LOAN_TERM_MS = 5 * DAY_MS;
const MAX_SEND_3D = 5_000_000;
const MAX_SEND_TO_ONE_DAY = 2_000_000;
const DEFAULT_COLOR = '#5b0000';
const MUTED_COLOR = '#777777';
const SUCCESS_COLOR = '#2f855a';
const WARNING_COLOR = '#b7791f';
const ERROR_COLOR = '#9b2c2c';

if (!db) {
  throw new Error('[Loans] Could not access the existing economy.sqlite database.');
}

// The loan system deliberately uses the existing economy database and wallet.
db.exec(`
  CREATE TABLE IF NOT EXISTS economy_loan_settings (
    guild_id TEXT PRIMARY KEY,
    request_channel_id TEXT NOT NULL,
    reviewer_role_id TEXT NOT NULL,
    updated_by TEXT,
    updated_at INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS economy_loans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    lender_id TEXT NOT NULL,
    borrower_id TEXT NOT NULL,
    principal INTEGER NOT NULL,
    interest_rate REAL NOT NULL,
    interest_amount INTEGER NOT NULL,
    total_due INTEGER NOT NULL,
    total_paid INTEGER NOT NULL DEFAULT 0,
    principal_paid INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    requested_at INTEGER NOT NULL,
    approved_at INTEGER,
    due_at INTEGER,
    decided_by TEXT,
    decided_at INTEGER,
    completed_at INTEGER,
    penalty_amount INTEGER NOT NULL DEFAULT 0,
    refund_amount INTEGER NOT NULL DEFAULT 0,
    review_channel_id TEXT,
    review_message_id TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_economy_loans_borrower_status
    ON economy_loans (guild_id, borrower_id, status);
  CREATE INDEX IF NOT EXISTS idx_economy_loans_lender_status
    ON economy_loans (guild_id, lender_id, status);
  CREATE INDEX IF NOT EXISTS idx_economy_loans_due
    ON economy_loans (status, due_at);

  CREATE UNIQUE INDEX IF NOT EXISTS idx_economy_loans_one_active_borrower
    ON economy_loans (guild_id, borrower_id)
    WHERE status = 'active';

  CREATE TABLE IF NOT EXISTS economy_loan_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    loan_id INTEGER NOT NULL,
    guild_id TEXT NOT NULL,
    borrower_id TEXT NOT NULL,
    lender_id TEXT NOT NULL,
    amount INTEGER NOT NULL,
    principal_part INTEGER NOT NULL DEFAULT 0,
    interest_part INTEGER NOT NULL DEFAULT 0,
    paid_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_economy_loan_payments_loan
    ON economy_loan_payments (loan_id, paid_at);
`);

const q = {
  getSettings: db.prepare(`SELECT * FROM economy_loan_settings WHERE guild_id = ?`),
  getLoan: db.prepare(`SELECT * FROM economy_loans WHERE id = ? AND guild_id = ?`),
  getActiveForBorrower: db.prepare(`
    SELECT * FROM economy_loans
    WHERE guild_id = ? AND borrower_id = ? AND status = 'active'
    LIMIT 1
  `),
  getPendingForUpdate: db.prepare(`
    SELECT * FROM economy_loans
    WHERE id = ? AND guild_id = ? AND status = 'pending'
  `),
  saveMessage: db.prepare(`
    UPDATE economy_loans
    SET review_channel_id = ?, review_message_id = ?
    WHERE id = ? AND guild_id = ?
  `),
  insertLoan: db.prepare(`
    INSERT INTO economy_loans (
      guild_id, lender_id, borrower_id, principal, interest_rate,
      interest_amount, total_due, requested_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `),
  setDenied: db.prepare(`
    UPDATE economy_loans
    SET status = 'denied', decided_by = ?, decided_at = ?, completed_at = ?
    WHERE id = ? AND guild_id = ? AND status = 'pending'
  `),
  updateActive: db.prepare(`
    UPDATE economy_loans
    SET status = 'active', approved_at = ?, due_at = ?, decided_by = ?, decided_at = ?
    WHERE id = ? AND guild_id = ? AND status = 'pending'
  `),
  updatePayment: db.prepare(`
    UPDATE economy_loans
    SET total_paid = ?, principal_paid = ?,
        status = ?, completed_at = ?
    WHERE id = ? AND guild_id = ? AND status = 'active'
  `),
  insertPayment: db.prepare(`
    INSERT INTO economy_loan_payments (
      loan_id, guild_id, borrower_id, lender_id, amount,
      principal_part, interest_part, paid_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `),
};

function money(value) {
  return `${Math.max(0, Number(value) || 0).toLocaleString('en-US')} Crowns`;
}

function makeEmbed(title, description, color = DEFAULT_COLOR) {
  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setTimestamp();
  if (description) embed.setDescription(description);
  return embed;
}

function formatRate(rate) {
  return `${Number(rate).toLocaleString('en-US', { maximumFractionDigits: 6 })}%`;
}

function parseAmount(raw) {
  if (raw === undefined || raw === null) return null;
  const value = String(raw).trim().replace(/,/g, '');
  const match = value.match(/^(\d+(?:\.\d+)?)([kmb])?$/i);
  if (!match) return null;
  const multiplier = ({ k: 1_000, m: 1_000_000, b: 1_000_000_000 })[(match[2] || '').toLowerCase()] || 1;
  const amount = Number(match[1]) * multiplier;
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;
  return amount;
}

function parseInterest(raw) {
  if (raw === undefined || raw === null) return null;
  const value = String(raw).trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(value)) return null;
  const rate = Number(value);
  if (!Number.isFinite(rate) || rate < 1 || rate > 100) return null;
  return rate;
}

function progressBar(paid, total, width = 14) {
  const pct = total > 0 ? Math.max(0, Math.min(1, paid / total)) : 0;
  const filled = Math.round(pct * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}  ${(pct * 100).toFixed(1)}%`;
}

function requestButtons(loanId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`loan:review:approve:${loanId}`)
      .setLabel('Accept')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`loan:review:deny:${loanId}`)
      .setLabel('Deny')
      .setStyle(ButtonStyle.Danger)
  );
}

function historyButtons(viewerId, targetId, page, pages) {
  if (pages <= 1) return [];
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`loan:history:${viewerId}:${targetId}:${page - 1}`)
      .setLabel('Previous')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page <= 0),
    new ButtonBuilder()
      .setCustomId(`loan:history:${viewerId}:${targetId}:${page + 1}`)
      .setLabel('Next')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page >= pages - 1)
  )];
}

function getSettings(guildId) {
  return q.getSettings.get(String(guildId)) || null;
}

function isBotOwner(client, userId) {
  let config = null;
  try { config = require('../config'); } catch {}
  const ids = new Set();
  if (config?.ownerId) ids.add(String(config.ownerId));
  if (Array.isArray(config?.ownerIds)) {
    for (const id of config.ownerIds) ids.add(String(id));
  }
  if (client?.ownerId) ids.add(String(client.ownerId));
  if (Array.isArray(client?.ownerIds)) {
    for (const id of client.ownerIds) ids.add(String(id));
  }
  if (process.env.OWNER_ID) ids.add(String(process.env.OWNER_ID));
  return ids.has(String(userId));
}

function canConfigure(client, message) {
  return Boolean(
    message.guild && message.member && (
      message.guild.ownerId === message.author.id ||
      message.member.permissions?.has(PermissionsBitField.Flags.ManageGuild) ||
      isBotOwner(client, message.author.id)
    )
  );
}

function canReview(client, interaction, settings) {
  if (isBotOwner(client, interaction.user.id)) return true;
  if (String(interaction.guild?.ownerId || '') === String(interaction.user.id)) return true;
  if (interaction.memberPermissions?.has(PermissionsBitField.Flags.ManageGuild)) return true;
  const roleId = String(settings?.reviewer_role_id || '');
  if (!roleId) return false;
  const roles = interaction.member?.roles;
  if (roles?.cache?.has) return roles.cache.has(roleId);
  return Array.isArray(roles) && roles.map(String).includes(roleId);
}

function checkSendLimits(guildId, senderId, recipientId, amount, now = Date.now()) {
  const gid = String(guildId);
  const sender = String(senderId);
  const recipient = String(recipientId);
  const value = Number(amount);
  if (!Number.isSafeInteger(value) || value <= 0) {
    return { ok: false, code: 'invalid_amount', message: 'The amount must be a positive whole number of Crowns.' };
  }

  const total3d = Number(db.prepare(`
    SELECT COALESCE(SUM(amount), 0) AS total
    FROM economy_transactions
    WHERE guild_id = ? AND user_id = ? AND type = 'give' AND timestamp >= ?
  `).get(gid, sender, Number(now) - 3 * DAY_MS)?.total || 0);

  const sameRecipient1d = Number(db.prepare(`
    SELECT COALESCE(SUM(amount), 0) AS total
    FROM economy_transactions
    WHERE guild_id = ? AND user_id = ? AND type = 'give'
      AND reason = ? AND timestamp >= ?
  `).get(
    gid,
    sender,
    `Crowns transferred to user ${recipient}`,
    Number(now) - DAY_MS
  )?.total || 0);

  if (total3d + value > MAX_SEND_3D) {
    return {
      ok: false,
      code: 'send_limit_3day',
      spent: total3d,
      requested: value,
      limit: MAX_SEND_3D,
      message: `This would exceed the 3-day sending limit of ${money(MAX_SEND_3D)}. You have already sent ${money(total3d)} in the current 3-day window.`,
    };
  }

  if (sameRecipient1d + value > MAX_SEND_TO_ONE_DAY) {
    return {
      ok: false,
      code: 'recipient_daily_limit',
      spent: sameRecipient1d,
      requested: value,
      limit: MAX_SEND_TO_ONE_DAY,
      message: `This would exceed the 24-hour limit of ${money(MAX_SEND_TO_ONE_DAY)} to this person. You have already sent ${money(sameRecipient1d)} to them in the current 24-hour window.`,
    };
  }

  return { ok: true, sent3d: total3d, sentToRecipient1d: sameRecipient1d };
}

function buildLoanEmbed(loan, status = loan.status) {
  const lender = `<@${loan.lender_id}>`;
  const borrower = `<@${loan.borrower_id}>`;
  const totalPaid = Number(loan.total_paid || 0);
  const remaining = Math.max(0, Number(loan.total_due || 0) - totalPaid);
  const principalRemaining = Math.max(0, Number(loan.principal || 0) - Number(loan.principal_paid || 0));
  const embed = new EmbedBuilder()
    .setColor(status === 'repaid' ? SUCCESS_COLOR : status === 'defaulted' ? ERROR_COLOR : status === 'denied' ? MUTED_COLOR : DEFAULT_COLOR)
    .setTitle(`Loan #${loan.id} — ${status.charAt(0).toUpperCase()}${status.slice(1)}`)
    .setTimestamp();

  if (status === 'pending') {
    embed.setDescription(`${lender} has requested approval to lend Crowns to ${borrower}.`);
    embed.addFields(
      { name: 'Lender', value: lender, inline: true },
      { name: 'Borrower', value: borrower, inline: true },
      { name: 'Principal', value: money(loan.principal), inline: true },
      { name: 'Interest Rate', value: formatRate(loan.interest_rate), inline: true },
      { name: 'Interest Amount', value: money(loan.interest_amount), inline: true },
      { name: 'Total Repayment', value: money(loan.total_due), inline: true }
    );
    embed.setFooter({ text: 'A reviewer must approve this request before funds are transferred.' });
    return embed;
  }

  if (status === 'denied') {
    embed.setDescription(`The loan request from ${lender} to ${borrower} was denied. No Crowns were transferred.`);
    return embed;
  }

  if (status === 'active') {
    const dueTs = Math.floor(Number(loan.due_at) / 1000);
    embed.setDescription(`${borrower} is repaying a loan from ${lender}.`);
    embed.addFields(
      { name: 'Lender', value: lender, inline: true },
      { name: 'Borrower', value: borrower, inline: true },
      { name: 'Principal', value: money(loan.principal), inline: true },
      { name: 'Interest', value: `${formatRate(loan.interest_rate)} · ${money(loan.interest_amount)}`, inline: true },
      { name: 'Total Repayment', value: money(loan.total_due), inline: true },
      { name: 'Paid So Far', value: money(totalPaid), inline: true },
      { name: 'Remaining', value: money(remaining), inline: true },
      { name: 'Repayment Progress', value: progressBar(totalPaid, loan.total_due), inline: false },
      { name: 'Deadline', value: `<t:${dueTs}:F>\n<t:${dueTs}:R>`, inline: false }
    );
    embed.setFooter({ text: 'Installment payments are accepted until the five-day deadline.' });
    return embed;
  }

  if (status === 'repaid') {
    embed.setDescription(`${borrower} has fully repaid the loan to ${lender}.`);
    embed.addFields(
      { name: 'Total Repaid', value: money(loan.total_due), inline: true },
      { name: 'Interest Rate', value: formatRate(loan.interest_rate), inline: true },
      { name: 'Final Status', value: 'Successfully repaid', inline: true },
      { name: 'Repayment Progress', value: progressBar(loan.total_due, loan.total_due), inline: false }
    );
    return embed;
  }

  if (status === 'defaulted') {
    embed.setDescription(`${borrower} did not complete repayment before the deadline.`);
    embed.addFields(
      { name: 'Original Principal', value: money(loan.principal), inline: true },
      { name: 'Paid Before Default', value: money(totalPaid), inline: true },
      { name: 'Default Deduction', value: money(loan.penalty_amount), inline: true },
      { name: 'Returned to Lender', value: money(loan.refund_amount), inline: true },
      { name: 'Unpaid Principal Before Default', value: money(principalRemaining), inline: true }
    );
    embed.setFooter({ text: 'The default deduction is twice the original principal. The lender is made whole for principal not already repaid.' });
    return embed;
  }

  return embed;
}

async function updateLoanMessage(client, loan) {
  if (!loan?.review_channel_id || !loan?.review_message_id) return;
  try {
    const channel = await client.channels.fetch(String(loan.review_channel_id));
    if (!channel?.isTextBased?.() || typeof channel.messages?.fetch !== 'function') return;
    const message = await channel.messages.fetch(String(loan.review_message_id));
    await message.edit({ embeds: [buildLoanEmbed(loan)], components: [] });
  } catch (error) {
    console.warn(`[Loans] Could not update announcement for loan #${loan.id}:`, error?.message || error);
  }
}

function settleOverdueLoans(now = Date.now()) {
  const dueLoans = db.prepare(`
    SELECT * FROM economy_loans
    WHERE status = 'active' AND due_at <= ?
    ORDER BY due_at ASC
  `).all(Number(now));

  if (!dueLoans.length) return [];

  const settled = [];
  const settleTx = db.transaction(() => {
    for (const candidate of dueLoans) {
      const loan = q.getLoan.get(Number(candidate.id), String(candidate.guild_id));
      if (!loan || loan.status !== 'active' || Number(loan.due_at) > Number(now)) continue;

      const principal = Number(loan.principal);
      const penalty = principal * 2;
      if (!Number.isSafeInteger(penalty)) {
        console.error(`[Loans] Loan #${loan.id} has an unsafe penalty amount; leaving it active.`);
        continue;
      }

      const refund = Math.max(0, principal - Number(loan.principal_paid || 0));
      economy.ensureUser(loan.guild_id, loan.borrower_id, now);
      economy.ensureUser(loan.guild_id, loan.lender_id, now);

      db.prepare(`
        UPDATE economy_users
        SET balance = balance - ?, lifetime_spent = lifetime_spent + ?
        WHERE guild_id = ? AND user_id = ?
      `).run(penalty, penalty, loan.guild_id, loan.borrower_id);

      db.prepare(`
        INSERT INTO economy_transactions (
          guild_id, user_id, actor_id, type, amount, reason, timestamp
        ) VALUES (?, ?, ?, 'loan_default_penalty', ?, ?, ?)
      `).run(
        loan.guild_id,
        loan.borrower_id,
        loan.lender_id,
        penalty,
        `Default deduction for loan #${loan.id}`,
        Number(now)
      );

      if (refund > 0) {
        economy.addCrowns(loan.guild_id, loan.lender_id, refund, {
          actorId: loan.borrower_id,
          type: 'loan_default_refund',
          reason: `Unrepaid principal returned after loan #${loan.id} defaulted`,
          timestamp: Number(now),
        });
      }

      db.prepare(`
        UPDATE economy_loans
        SET status = 'defaulted', penalty_amount = ?, refund_amount = ?, completed_at = ?
        WHERE id = ? AND guild_id = ? AND status = 'active'
      `).run(penalty, refund, Number(now), loan.id, loan.guild_id);

      settled.push({
        ...loan,
        status: 'defaulted',
        penalty_amount: penalty,
        refund_amount: refund,
        completed_at: Number(now),
      });
    }
  });

  settleTx();
  return settled;
}

async function processOverdueLoans(client) {
  const settled = settleOverdueLoans(Date.now());
  for (const loan of settled) await updateLoanMessage(client, loan);
  return settled.length;
}

async function resolveTargetId(client, message, raw, requireGuildMember = false) {
  const query = String(raw || '').trim();
  if (!query) return null;

  let user = null;
  const mention = query.match(/^<@!?(\d{15,20})>$/);
  const idMatch = query.match(/^\d{15,20}$/);
  const directId = mention?.[1] || (idMatch ? query : null);

  if (directId) {
    if (requireGuildMember) {
      const member = await message.guild.members.fetch(directId).catch(() => null);
      return member?.id || null;
    }
    return directId;
  }

  if (typeof message.resolveUser === 'function') {
    user = await message.resolveUser(query).catch(() => null);
  }
  if (!user) {
    const lowered = query.toLowerCase();
    const cached = client.users.cache.find(item =>
      item.username?.toLowerCase() === lowered ||
      item.globalName?.toLowerCase() === lowered ||
      item.tag?.toLowerCase() === lowered
    );
    user = cached || null;
  }
  if (!user && message.guild.members?.search) {
    const matches = await message.guild.members.search({ query, limit: 10 }).catch(() => null);
    if (matches?.size) {
      const exact = matches.find(member =>
        member.user.username?.toLowerCase() === query.toLowerCase() ||
        member.user.globalName?.toLowerCase() === query.toLowerCase() ||
        member.displayName?.toLowerCase() === query.toLowerCase() ||
        member.user.tag?.toLowerCase() === query.toLowerCase()
      );
      user = exact?.user || null;
    }
  }
  if (!user) return null;

  if (requireGuildMember) {
    const member = await message.guild.members.fetch(user.id).catch(() => null);
    return member?.id || null;
  }
  return String(user.id);
}

function getHistoryPage(guildId, userId, page = 0, pageSize = 5) {
  const gid = String(guildId);
  const uid = String(userId);
  const total = Number(db.prepare(`
    SELECT COUNT(*) AS count FROM economy_loans
    WHERE guild_id = ? AND (lender_id = ? OR borrower_id = ?)
  `).get(gid, uid, uid)?.count || 0);
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(pages - 1, Math.floor(Number(page) || 0)));

  const stats = db.prepare(`
    SELECT
      SUM(CASE WHEN lender_id = ? THEN 1 ELSE 0 END) AS given_count,
      SUM(CASE WHEN borrower_id = ? THEN 1 ELSE 0 END) AS received_count,
      SUM(CASE WHEN status = 'repaid' THEN 1 ELSE 0 END) AS repaid_count,
      SUM(CASE WHEN borrower_id = ? AND status = 'defaulted' THEN 1 ELSE 0 END) AS default_count,
      SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_count,
      SUM(CASE WHEN borrower_id = ? AND status = 'defaulted' THEN penalty_amount ELSE 0 END) AS defaulted_amount
    FROM economy_loans
    WHERE guild_id = ? AND (lender_id = ? OR borrower_id = ?)
  `).get(uid, uid, uid, uid, gid, uid, uid);

  const rows = db.prepare(`
    SELECT * FROM economy_loans
    WHERE guild_id = ? AND (lender_id = ? OR borrower_id = ?)
    ORDER BY requested_at DESC, id DESC
    LIMIT ? OFFSET ?
  `).all(gid, uid, uid, pageSize, safePage * pageSize);

  return { total, pages, page: safePage, stats, rows };
}

function buildHistoryEmbed(userId, data) {
  const stats = data.stats || {};
  const embed = makeEmbed('Loan History', `Loan records for <@${userId}>.`);
  embed.addFields(
    { name: 'Loans Given', value: String(Number(stats.given_count || 0)), inline: true },
    { name: 'Loans Received', value: String(Number(stats.received_count || 0)), inline: true },
    { name: 'Successfully Repaid', value: String(Number(stats.repaid_count || 0)), inline: true },
    { name: 'Defaults', value: String(Number(stats.default_count || 0)), inline: true },
    { name: 'Active Loans', value: String(Number(stats.active_count || 0)), inline: true },
    { name: 'Total Defaulted', value: money(stats.defaulted_amount || 0), inline: true }
  );

  if (!data.rows.length) {
    embed.addFields({ name: 'Recent Activity', value: 'No loan records were found.' });
  } else {
    const lines = data.rows.map(loan => {
      const isLender = String(loan.lender_id) === String(userId);
      const counterpart = isLender ? loan.borrower_id : loan.lender_id;
      const direction = isLender ? 'Given to' : 'Borrowed from';
      const status = loan.status.charAt(0).toUpperCase() + loan.status.slice(1);
      const outstanding = loan.status === 'active'
        ? ` · ${money(Math.max(0, Number(loan.total_due) - Number(loan.total_paid)))} left`
        : '';
      return `**#${loan.id} · ${status}** — ${direction} <@${counterpart}>\n${money(loan.principal)} principal · ${formatRate(loan.interest_rate)} interest${outstanding}`;
    });
    embed.addFields({ name: `Recent Activity · Page ${data.page + 1}/${data.pages}`, value: lines.join('\n\n').slice(0, 1024) });
  }
  embed.setFooter({ text: `${data.total} total record${data.total === 1 ? '' : 's'} · Use the buttons to browse older activity.` });
  return embed;
}

function setLoanSettings(guildId, channelId, roleId, userId) {
  db.prepare(`
    INSERT INTO economy_loan_settings (guild_id, request_channel_id, reviewer_role_id, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(guild_id) DO UPDATE SET
      request_channel_id = excluded.request_channel_id,
      reviewer_role_id = excluded.reviewer_role_id,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at
  `).run(String(guildId), String(channelId), String(roleId), String(userId), Date.now());
}

function removeLoanSettings(guildId) {
  db.prepare(`DELETE FROM economy_loan_settings WHERE guild_id = ?`).run(String(guildId));
}

async function createLoanRequest(client, message, borrowerId, principal, rate) {
  const guildId = String(message.guild.id);
  const lenderId = String(message.author.id);
  const settings = getSettings(guildId);
  if (!settings) {
    return { ok: false, message: 'Loans have not been configured yet. A server manager must run the loan setup command first.' };
  }
  if (lenderId === String(borrowerId)) return { ok: false, message: 'You cannot issue a loan to yourself.' };
  if (economy.getBalance(guildId, lenderId) < principal) {
    return { ok: false, message: `You need at least ${money(principal)} in your wallet to request this loan.` };
  }
  if (typeof economy.isRegistered === 'function' && !economy.isRegistered(guildId, borrowerId)) {
    return { ok: false, message: 'The borrower must register for the economy before receiving a loan.' };
  }
  if (q.getActiveForBorrower.get(guildId, borrowerId)) {
    return { ok: false, message: 'This borrower already has an active loan. They must finish repaying it before receiving another.' };
  }
  if (economy.getBalance(guildId, borrowerId) < 0) {
    return { ok: false, message: 'This borrower has a negative Crown balance from a previous default. They must clear that balance before taking another loan.' };
  }
  const limits = checkSendLimits(guildId, lenderId, borrowerId, principal);
  if (!limits.ok) return { ok: false, message: limits.message };

  const interestAmount = Math.round(principal * (rate / 100));
  const totalDue = principal + interestAmount;
  if (!Number.isSafeInteger(totalDue) || !Number.isSafeInteger(principal * 2)) {
    return { ok: false, message: 'That loan amount is too large to process safely.' };
  }

  const insertTx = db.transaction(() => {
    if (q.getActiveForBorrower.get(guildId, borrowerId)) {
      return { ok: false, message: 'This borrower already has an active loan.' };
    }
    const currentLimits = checkSendLimits(guildId, lenderId, borrowerId, principal);
    if (!currentLimits.ok) return { ok: false, message: currentLimits.message };
    const result = q.insertLoan.run(guildId, lenderId, borrowerId, principal, rate, interestAmount, totalDue, Date.now());
    return { ok: true, loanId: Number(result.lastInsertRowid) };
  });
  const inserted = insertTx();
  if (!inserted.ok) return inserted;

  const channel = await client.channels.fetch(String(settings.request_channel_id)).catch(() => null);
  if (!channel?.isTextBased?.() || typeof channel.send !== 'function') {
    db.prepare(`DELETE FROM economy_loans WHERE id = ? AND guild_id = ? AND status = 'pending'`).run(inserted.loanId, guildId);
    return { ok: false, message: 'The configured loan request channel is unavailable. Ask a server manager to check the setup.' };
  }

  const loan = q.getLoan.get(inserted.loanId, guildId);
  let sent;
  try {
    sent = await channel.send({
      embeds: [buildLoanEmbed(loan, 'pending')],
      components: [requestButtons(inserted.loanId)],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    console.error('[Loans] Could not post a loan request:', error);
    db.prepare(`DELETE FROM economy_loans WHERE id = ? AND guild_id = ? AND status = 'pending'`).run(inserted.loanId, guildId);
    return { ok: false, message: 'I could not post the request. Check my View Channel, Send Messages, Embed Links, and Read Message History permissions.' };
  }

  q.saveMessage.run(String(channel.id), String(sent.id), inserted.loanId, guildId);
  return { ok: true, loanId: inserted.loanId, channelId: channel.id };
}

function approveLoan(guildId, loanId, reviewerId, now = Date.now()) {
  const approveTx = db.transaction(() => {
    const loan = q.getPendingForUpdate.get(Number(loanId), String(guildId));
    if (!loan) return { ok: false, code: 'not_pending', message: 'This request has already been decided or no longer exists.' };
    if (q.getActiveForBorrower.get(String(guildId), String(loan.borrower_id))) {
      return { ok: false, code: 'borrower_active', message: 'This borrower already has an active loan and must finish repaying it first.' };
    }
    if (economy.getBalance(guildId, loan.borrower_id) < 0) {
      return { ok: false, code: 'borrower_negative', message: 'This borrower has a negative Crown balance from a previous default and must clear it before receiving another loan.' };
    }
    if (economy.getBalance(guildId, loan.lender_id) < Number(loan.principal)) {
      return { ok: false, code: 'insufficient_funds', message: 'The lender no longer has enough Crowns to fund this loan. The request remains pending.' };
    }
    const limits = checkSendLimits(guildId, loan.lender_id, loan.borrower_id, Number(loan.principal), now);
    if (!limits.ok) return { ok: false, code: limits.code, message: `${limits.message} The request remains pending.` };

    const removed = economy.removeCrowns(guildId, loan.lender_id, Number(loan.principal), {
      actorId: reviewerId,
      type: 'give',
      reason: `Crowns transferred to user ${loan.borrower_id}`,
      timestamp: Number(now),
    });
    if (!removed) return { ok: false, code: 'insufficient_funds', message: 'The lender no longer has enough Crowns. The request remains pending.' };

    const added = economy.addCrowns(guildId, loan.borrower_id, Number(loan.principal), {
      actorId: loan.lender_id,
      type: 'receive',
      reason: `Crowns received from user ${loan.lender_id}`,
      timestamp: Number(now),
    });
    if (!added) throw new Error(`Could not credit borrower for loan #${loan.id}.`);

    const dueAt = Number(now) + LOAN_TERM_MS;
    const updated = q.updateActive.run(Number(now), dueAt, String(reviewerId), Number(now), Number(loan.id), String(guildId));
    if (updated.changes !== 1) throw new Error(`Could not activate loan #${loan.id}.`);
    return {
      ok: true,
      loan: q.getLoan.get(Number(loan.id), String(guildId)),
    };
  });
  return approveTx();
}

function denyLoan(guildId, loanId, reviewerId, now = Date.now()) {
  const result = q.setDenied.run(String(reviewerId), Number(now), Number(now), Number(loanId), String(guildId));
  if (result.changes !== 1) return { ok: false, message: 'This request has already been decided or no longer exists.' };
  return { ok: true, loan: q.getLoan.get(Number(loanId), String(guildId)) };
}

function repayLoan(guildId, borrowerId, lenderId, amount, now = Date.now()) {
  const repayTx = db.transaction(() => {
    const loan = db.prepare(`
      SELECT * FROM economy_loans
      WHERE guild_id = ? AND borrower_id = ? AND lender_id = ? AND status = 'active'
      LIMIT 1
    `).get(String(guildId), String(borrowerId), String(lenderId));
    if (!loan) return { ok: false, message: 'You do not have an active loan from that user.' };
    if (Number(loan.due_at) <= Number(now)) return { ok: false, message: 'The repayment deadline has passed. This loan is being processed as a default.' };

    const remaining = Number(loan.total_due) - Number(loan.total_paid);
    if (amount > remaining) {
      return { ok: false, message: `You only have ${money(remaining)} left to repay. Please enter an amount no greater than that.` };
    }
    if (economy.getBalance(guildId, borrowerId) < amount) {
      return { ok: false, message: `You need ${money(amount)} in your wallet to make this installment.` };
    }

    const removed = economy.removeCrowns(guildId, borrowerId, amount, {
      actorId: borrowerId,
      type: 'loan_repayment',
      reason: `Installment for loan #${loan.id}`,
      timestamp: Number(now),
    });
    if (!removed) return { ok: false, message: 'Your wallet balance changed. Please try the installment again.' };

    const added = economy.addCrowns(guildId, lenderId, amount, {
      actorId: borrowerId,
      type: 'loan_repayment_received',
      reason: `Installment received for loan #${loan.id}`,
      timestamp: Number(now),
    });
    if (!added) throw new Error(`Could not credit lender for loan #${loan.id}.`);

    const principalRemainingBefore = Math.max(0, Number(loan.principal) - Number(loan.principal_paid));
    const principalPart = Math.min(amount, principalRemainingBefore);
    const interestPart = amount - principalPart;
    const newTotalPaid = Number(loan.total_paid) + amount;
    const newPrincipalPaid = Number(loan.principal_paid) + principalPart;
    const isRepaid = newTotalPaid >= Number(loan.total_due);

    q.insertPayment.run(
      Number(loan.id), String(guildId), String(borrowerId), String(lenderId),
      amount, principalPart, interestPart, Number(now)
    );
    q.updatePayment.run(
      newTotalPaid,
      newPrincipalPaid,
      isRepaid ? 'repaid' : 'active',
      isRepaid ? Number(now) : null,
      Number(loan.id),
      String(guildId)
    );

    return {
      ok: true,
      amount,
      loan: q.getLoan.get(Number(loan.id), String(guildId)),
      completed: isRepaid,
    };
  });
  return repayTx();
}

async function handleReviewInteraction(client, interaction, action, loanId) {
  const loan = q.getLoan.get(Number(loanId), String(interaction.guildId));
  if (!loan) {
    return interaction.reply({ content: 'This loan request could not be found.', ephemeral: true });
  }
  const settings = getSettings(interaction.guildId);
  if (!canReview(client, interaction, settings)) {
    return interaction.reply({ content: 'You are not authorized to review loan requests.', ephemeral: true });
  }
  if (loan.status !== 'pending') {
    return interaction.reply({ content: 'This request has already been decided.', ephemeral: true });
  }

  if (action === 'deny') {
    const result = denyLoan(interaction.guildId, loanId, interaction.user.id);
    if (!result.ok) return interaction.reply({ content: result.message, ephemeral: true });
    await interaction.update({ embeds: [buildLoanEmbed(result.loan)], components: [] });
    return;
  }

  const result = approveLoan(interaction.guildId, loanId, interaction.user.id);
  if (!result.ok) {
    return interaction.reply({
      embeds: [makeEmbed('Loan Not Approved', result.message, WARNING_COLOR)],
      ephemeral: true,
    });
  }
  await interaction.update({ embeds: [buildLoanEmbed(result.loan)], components: [] });
}

async function handleHistoryInteraction(interaction, viewerId, targetId, page) {
  if (String(interaction.user.id) !== String(viewerId)) {
    return interaction.reply({ content: 'Only the person who opened this history can change its page.', ephemeral: true });
  }
  const data = getHistoryPage(interaction.guildId, targetId, page);
  await interaction.update({
    embeds: [buildHistoryEmbed(targetId, data)],
    components: historyButtons(viewerId, targetId, data.page, data.pages),
  });
}

async function onInteraction(client, interaction) {
  if (!interaction.isButton?.() || !interaction.customId?.startsWith('loan:')) return;
  const parts = interaction.customId.split(':');
  try {
    if (parts[1] === 'review' && ['approve', 'deny'].includes(parts[2])) {
      await handleReviewInteraction(client, interaction, parts[2], parts[3]);
      return;
    }
    if (parts[1] === 'history' && parts.length === 5) {
      await handleHistoryInteraction(interaction, parts[2], parts[3], Number(parts[4]));
    }
  } catch (error) {
    console.error('[Loans] Button interaction failed:', error);
    const payload = { content: 'Something went wrong while processing that loan action.', ephemeral: true };
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp(payload).catch(() => {});
    } else {
      await interaction.reply(payload).catch(() => {});
    }
  }
}

function init(client) {
  if (!client || client._loanHandlerInitialized) return;
  client._loanHandlerInitialized = true;
  client.on('interactionCreate', interaction => onInteraction(client, interaction));

  const runStartup = async () => {
    await processOverdueLoans(client);
    if (client._loanInterval) clearInterval(client._loanInterval);
    client._loanInterval = setInterval(() => {
      processOverdueLoans(client).catch(error => console.error('[Loans] Overdue processing failed:', error));
    }, 30_000);
    client._loanInterval.unref?.();
  };

  if (client.isReady?.()) {
    runStartup().catch(error => console.error('[Loans] Startup processing failed:', error));
  } else {
    client.once('ready', () => runStartup().catch(error => console.error('[Loans] Startup processing failed:', error)));
  }
}

module.exports = {
  init,
  money,
  parseAmount,
  parseInterest,
  getSettings,
  setLoanSettings,
  removeLoanSettings,
  checkSendLimits,
  createLoanRequest,
  resolveTargetId,
  repayLoan,
  getHistoryPage,
  buildHistoryEmbed,
  historyButtons,
  processOverdueLoans,
  buildLoanEmbed,
};

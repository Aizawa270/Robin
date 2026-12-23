'use strict';

const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionsBitField,
} = require('discord.js');
const economy = require('./economy');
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

// Use the existing economy database. Migrate the old review-channel setting
// into the new log-channel setting without touching loan or wallet records.
function createLoanSettingsTable() {
  const columns = db.prepare('PRAGMA table_info(economy_loan_settings)').all();

  const createSql = `
    CREATE TABLE IF NOT EXISTS economy_loan_settings (
      guild_id TEXT PRIMARY KEY,
      log_channel_id TEXT NOT NULL,
      updated_by TEXT,
      updated_at INTEGER NOT NULL DEFAULT 0
    )
  `;

  if (!columns.length) {
    db.exec(createSql);
    return;
  }

  const names = new Set(columns.map(column => column.name));
  if (names.has('log_channel_id')) return;

  const channelColumn = names.has('request_channel_id') ? 'request_channel_id' : 'NULL';
  const updatedByColumn = names.has('updated_by') ? 'updated_by' : 'NULL';
  const updatedAtColumn = names.has('updated_at') ? 'updated_at' : '0';

  const migrate = db.transaction(() => {
    db.exec('ALTER TABLE economy_loan_settings RENAME TO economy_loan_settings_legacy');
    db.exec(createSql);
    db.exec(`
      INSERT INTO economy_loan_settings (guild_id, log_channel_id, updated_by, updated_at)
      SELECT guild_id, ${channelColumn}, ${updatedByColumn}, ${updatedAtColumn}
      FROM economy_loan_settings_legacy
    `);
    db.exec('DROP TABLE economy_loan_settings_legacy');
  });
  migrate();
}

createLoanSettingsTable();

db.exec(`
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
    review_message_id TEXT,
    request_channel_id TEXT,
    request_message_id TEXT,
    log_channel_id TEXT,
    log_message_id TEXT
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

// Keep the borrower's interactive request separate from the private audit log.
// The legacy review_* columns remain available for older loan records.
function ensureLoanMessageColumns() {
  const columns = new Set(db.prepare('PRAGMA table_info(economy_loans)').all().map(column => column.name));
  const additions = [
    ['request_channel_id', 'TEXT'],
    ['request_message_id', 'TEXT'],
    ['log_channel_id', 'TEXT'],
    ['log_message_id', 'TEXT'],
  ];
  for (const [name, type] of additions) {
    if (!columns.has(name)) db.exec(`ALTER TABLE economy_loans ADD COLUMN ${name} ${type}`);
  }
}
ensureLoanMessageColumns();

const q = {
  getSettings: db.prepare('SELECT * FROM economy_loan_settings WHERE guild_id = ?'),
  getLoan: db.prepare('SELECT * FROM economy_loans WHERE id = ? AND guild_id = ?'),
  getActiveForBorrower: db.prepare(`
    SELECT * FROM economy_loans
    WHERE guild_id = ? AND borrower_id = ? AND status = 'active'
    LIMIT 1
  `),
  getPendingForUpdate: db.prepare(`
    SELECT * FROM economy_loans
    WHERE id = ? AND guild_id = ? AND status = 'pending'
  `),
  saveRequestMessage: db.prepare(`
    UPDATE economy_loans
    SET request_channel_id = ?, request_message_id = ?
    WHERE id = ? AND guild_id = ?
  `),
  saveLogMessage: db.prepare(`
    UPDATE economy_loans
    SET log_channel_id = ?, log_message_id = ?
    WHERE id = ? AND guild_id = ?
  `),
  insertLoan: db.prepare(`
    INSERT INTO economy_loans (
      guild_id, lender_id, borrower_id, principal, interest_rate,
      interest_amount, total_due, requested_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `),
  updateActive: db.prepare(`
    UPDATE economy_loans
    SET status = 'active', approved_at = ?, due_at = ?, decided_by = ?, decided_at = ?
    WHERE id = ? AND guild_id = ? AND status = 'pending'
  `),
  updateDeclined: db.prepare(`
    UPDATE economy_loans
    SET status = 'declined', decided_by = ?, decided_at = ?, completed_at = ?
    WHERE id = ? AND guild_id = ? AND status = 'pending'
  `),
  updatePayment: db.prepare(`
    UPDATE economy_loans
    SET total_paid = ?, principal_paid = ?, status = ?, completed_at = ?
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
  const embed = new EmbedBuilder().setColor(color).setTimestamp();
  if (title) embed.setTitle(title);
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

// Interest is optional in the command. An omitted value is passed as zero.
function parseInterest(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return 0;
  const value = String(raw).trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(value)) return null;
  const rate = Number(value);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) return null;
  return rate;
}

function progressBar(paid, total, width = 14) {
  const pct = total > 0 ? Math.max(0, Math.min(1, paid / total)) : 0;
  const filled = Math.round(pct * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}  ${(pct * 100).toFixed(1)}%`;
}

function requestButtons(loanId) {
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`loan:accept:${loanId}`)
      .setLabel('Accept')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`loan:decline:${loanId}`)
      .setLabel('Decline')
      .setStyle(ButtonStyle.Danger)
  )];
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

function checkSendLimits(guildId, senderId, recipientId, amount, now = Date.now()) {
  const gid = String(guildId);
  const sender = String(senderId);
  const recipient = String(recipientId);
  const value = Number(amount);
  if (!Number.isSafeInteger(value) || value <= 0) {
    return { ok: false, code: 'invalid_amount', message: 'Enter a valid amount of Crowns.' };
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
      message: `The 3-day sending limit is ${money(MAX_SEND_3D)}. You have already sent ${money(total3d)} in this window.`,
    };
  }

  if (sameRecipient1d + value > MAX_SEND_TO_ONE_DAY) {
    return {
      ok: false,
      code: 'recipient_daily_limit',
      message: `The 24-hour limit to this member is ${money(MAX_SEND_TO_ONE_DAY)}. You have already sent ${money(sameRecipient1d)} to them in this window.`,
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

  const color = status === 'repaid'
    ? SUCCESS_COLOR
    : status === 'defaulted'
      ? ERROR_COLOR
      : status === 'declined'
        ? MUTED_COLOR
        : status === 'active'
          ? SUCCESS_COLOR
          : DEFAULT_COLOR;

  const titleStatus = status.charAt(0).toUpperCase() + status.slice(1);
  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(`Loan #${loan.id} · ${titleStatus}`)
    .setTimestamp();

  if (status === 'pending') {
    embed.setDescription(`${lender} offered a loan to ${borrower}.`);
    embed.addFields(
      { name: 'Loan Amount', value: money(loan.principal), inline: true },
      { name: 'Total Due', value: money(loan.total_due), inline: true }
    );
    if (Number(loan.interest_amount) > 0) {
      embed.addFields({ name: 'Interest', value: `${formatRate(loan.interest_rate)} · ${money(loan.interest_amount)}`, inline: true });
    }
    embed.setFooter({ text: 'Only the borrower can accept or decline. No Crowns move until accepted.' });
    return embed;
  }

  if (status === 'declined') {
    embed.setDescription(`${borrower} declined the loan offered by ${lender}.`);
    embed.addFields({ name: 'Loan Amount', value: money(loan.principal), inline: true });
    return embed;
  }

  if (status === 'active') {
    const dueTs = Math.floor(Number(loan.due_at) / 1000);
    embed.setDescription(`${borrower} received a loan from ${lender}.`);
    embed.addFields(
      { name: 'Received Loan', value: money(loan.principal), inline: true },
      { name: 'Total Due', value: money(loan.total_due), inline: true },
      { name: 'Paid', value: money(totalPaid), inline: true },
      { name: 'Remaining', value: money(remaining), inline: true },
      { name: 'Progress', value: progressBar(totalPaid, loan.total_due), inline: false },
      { name: 'Deadline', value: `<t:${dueTs}:F> · <t:${dueTs}:R>`, inline: false }
    );
    if (Number(loan.interest_amount) > 0) {
      embed.addFields({ name: 'Interest', value: `${formatRate(loan.interest_rate)} · ${money(loan.interest_amount)}`, inline: true });
    }
    return embed;
  }

  if (status === 'repaid') {
    embed.setDescription(`${borrower} repaid the loan to ${lender}.`);
    embed.addFields(
      { name: 'Received Loan', value: money(loan.principal), inline: true },
      { name: 'Total Repaid', value: money(loan.total_due), inline: true }
    );
    if (Number(loan.interest_amount) > 0) {
      embed.addFields({ name: 'Interest', value: money(loan.interest_amount), inline: true });
    }
    return embed;
  }

  if (status === 'defaulted') {
    embed.setDescription(`${borrower} did not finish repaying the loan from ${lender}.`);
    embed.addFields(
      { name: 'Received Loan', value: money(loan.principal), inline: true },
      { name: 'Paid', value: money(totalPaid), inline: true },
      { name: 'Deduction', value: money(loan.penalty_amount), inline: true },
      { name: 'Returned to Lender', value: money(loan.refund_amount), inline: true },
      { name: 'Unpaid Amount', value: money(principalRemaining), inline: true }
    );
  }

  return embed;
}

async function updateLoanMessage(client, loan, options = {}) {
  if (!loan) return false;

  const updateRequest = options.updateRequest !== false;
  const targets = [];

  if (updateRequest && loan.request_channel_id && loan.request_message_id) {
    targets.push({
      channelId: loan.request_channel_id,
      messageId: loan.request_message_id,
      label: 'request',
    });
  }

  // review_* is the legacy location used by earlier versions for the log post.
  const logChannelId = loan.log_channel_id || loan.review_channel_id;
  const logMessageId = loan.log_message_id || loan.review_message_id;
  if (logChannelId && logMessageId) {
    targets.push({ channelId: logChannelId, messageId: logMessageId, label: 'log' });
  }

  let updatedAny = false;
  for (const target of targets) {
    try {
      const channel = await client.channels.fetch(String(target.channelId));
      if (!channel?.isTextBased?.() || typeof channel.messages?.fetch !== 'function') continue;
      const sentMessage = await channel.messages.fetch(String(target.messageId));
      await sentMessage.edit({
        embeds: [buildLoanEmbed(loan)],
        components: [],
        allowedMentions: { parse: [] },
      });
      updatedAny = true;
    } catch (error) {
      console.warn(`[Loans] Could not update ${target.label} for loan #${loan.id}:`, error?.message || error);
    }
  }
  return updatedAny;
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
    user = client.users.cache.find(item =>
      item.username?.toLowerCase() === lowered ||
      item.globalName?.toLowerCase() === lowered ||
      item.tag?.toLowerCase() === lowered
    ) || null;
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
  const embed = makeEmbed('Loan History', `Records for <@${userId}>.`);
  embed.addFields(
    { name: 'Given', value: String(Number(stats.given_count || 0)), inline: true },
    { name: 'Received', value: String(Number(stats.received_count || 0)), inline: true },
    { name: 'Repaid', value: String(Number(stats.repaid_count || 0)), inline: true },
    { name: 'Defaults', value: String(Number(stats.default_count || 0)), inline: true },
    { name: 'Active', value: String(Number(stats.active_count || 0)), inline: true },
    { name: 'Defaulted Amount', value: money(stats.defaulted_amount || 0), inline: true }
  );

  if (!data.rows.length) {
    embed.addFields({ name: 'Activity', value: 'No loan records.' });
  } else {
    const lines = data.rows.map(loan => {
      const isLender = String(loan.lender_id) === String(userId);
      const counterpart = isLender ? loan.borrower_id : loan.lender_id;
      const direction = isLender ? 'To' : 'From';
      const status = loan.status.charAt(0).toUpperCase() + loan.status.slice(1);
      const outstanding = loan.status === 'active'
        ? ` · ${money(Math.max(0, Number(loan.total_due) - Number(loan.total_paid)))} left`
        : '';
      return `**#${loan.id} · ${status}** — ${direction} <@${counterpart}>\n${money(loan.principal)}${outstanding}`;
    });
    embed.addFields({ name: `Activity · ${data.page + 1}/${data.pages}`, value: lines.join('\n\n').slice(0, 1024) });
  }
  embed.setFooter({ text: `${data.total} record${data.total === 1 ? '' : 's'}` });
  return embed;
}

function setLoanSettings(guildId, channelId, userId) {
  db.prepare(`
    INSERT INTO economy_loan_settings (guild_id, log_channel_id, updated_by, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id) DO UPDATE SET
      log_channel_id = excluded.log_channel_id,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at
  `).run(String(guildId), String(channelId), String(userId), Date.now());
}

function removeLoanSettings(guildId) {
  db.prepare('DELETE FROM economy_loan_settings WHERE guild_id = ?').run(String(guildId));
}

async function createLoan(client, message, borrowerId, principal, rate = 0) {
  const guildId = String(message.guild.id);
  const lenderId = String(message.author.id);
  const borrower = String(borrowerId);
  const settings = getSettings(guildId);

  if (!settings?.log_channel_id) {
    return { ok: false, message: 'Loan logs are not configured. Run the loan logsetup command first.' };
  }
  if (lenderId === borrower) return { ok: false, message: 'You cannot lend Crowns to yourself.' };
  if (!Number.isSafeInteger(Number(principal)) || Number(principal) <= 0) {
    return { ok: false, message: 'Enter a valid amount of Crowns.' };
  }
  if (!Number.isFinite(Number(rate)) || Number(rate) < 0 || Number(rate) > 100) {
    return { ok: false, message: 'Enter a valid interest rate from 0% to 100%.' };
  }
  if (economy.getBalance(guildId, lenderId) < principal) {
    return { ok: false, message: `You need ${money(principal)} in your wallet.` };
  }
  if (typeof economy.isRegistered === 'function' && !economy.isRegistered(guildId, borrower)) {
    return { ok: false, message: 'The borrower must register for the economy first.' };
  }

  const existing = db.prepare(`
    SELECT id, status FROM economy_loans
    WHERE guild_id = ? AND borrower_id = ? AND status IN ('pending', 'active')
    LIMIT 1
  `).get(guildId, borrower);
  if (existing) {
    return {
      ok: false,
      message: existing.status === 'pending'
        ? 'This member already has a loan request waiting for their response.'
        : 'This member already has an active loan.',
    };
  }
  if (economy.getBalance(guildId, borrower) < 0) {
    return { ok: false, message: 'This member must clear their negative Crown balance before receiving another loan.' };
  }

  const interestAmount = Math.round(Number(principal) * (Number(rate) / 100));
  const totalDue = Number(principal) + interestAmount;
  if (!Number.isSafeInteger(totalDue) || !Number.isSafeInteger(Number(principal) * 2)) {
    return { ok: false, message: 'That loan amount is too large.' };
  }

  // The request is posted where the command was used. The configured log
  // channel receives a separate, non-interactive copy for staff records.
  const requestChannel = message.channel;
  if (!requestChannel?.isTextBased?.() || typeof message.reply !== 'function') {
    return { ok: false, message: 'I cannot post the borrower request in this channel.' };
  }

  const logChannel = await client.channels.fetch(String(settings.log_channel_id)).catch(() => null);
  if (!logChannel?.isTextBased?.() || typeof logChannel.send !== 'function' || String(logChannel.guildId) !== guildId) {
    return { ok: false, message: 'The configured loan log channel is unavailable. Check `loan logsetup`.' };
  }

  const botMember = message.guild.members.me;
  const logPermissions = botMember ? logChannel.permissionsFor?.(botMember) : null;
  if (logPermissions) {
    const required = [
      PermissionsBitField.Flags.ViewChannel,
      PermissionsBitField.Flags.SendMessages,
      PermissionsBitField.Flags.EmbedLinks,
    ];
    if (!required.every(permission => logPermissions.has(permission))) {
      return { ok: false, message: 'I need View Channel, Send Messages, and Embed Links permissions in the loan log channel.' };
    }
  }

  const requestPermissions = botMember ? requestChannel.permissionsFor?.(botMember) : null;
  if (requestPermissions) {
    const required = [
      PermissionsBitField.Flags.ViewChannel,
      PermissionsBitField.Flags.SendMessages,
      PermissionsBitField.Flags.EmbedLinks,
    ];
    if (!required.every(permission => requestPermissions.has(permission))) {
      return { ok: false, message: 'I need View Channel, Send Messages, and Embed Links permissions in the channel where you used the loan command.' };
    }
  }

  const now = Date.now();
  const insertTx = db.transaction(() => {
    const pendingOrActive = db.prepare(`
      SELECT id, status FROM economy_loans
      WHERE guild_id = ? AND borrower_id = ? AND status IN ('pending', 'active')
      LIMIT 1
    `).get(guildId, borrower);
    if (pendingOrActive) {
      return {
        ok: false,
        message: pendingOrActive.status === 'pending'
          ? 'This member already has a loan request waiting for their response.'
          : 'This member already has an active loan.',
      };
    }
    if (economy.getBalance(guildId, lenderId) < principal) {
      return { ok: false, message: 'Your wallet balance is no longer high enough.' };
    }

    const inserted = q.insertLoan.run(
      guildId,
      lenderId,
      borrower,
      Number(principal),
      Number(rate),
      interestAmount,
      totalDue,
      now
    );
    return { ok: true, loanId: Number(inserted.lastInsertRowid) };
  });

  const created = insertTx();
  if (!created.ok) return created;

  const pendingLoan = q.getLoan.get(created.loanId, guildId);
  let requestMessage = null;
  try {
    // This is the only message that carries Accept / Decline buttons.
    requestMessage = await message.reply({
      embeds: [buildLoanEmbed(pendingLoan, 'pending')],
      components: requestButtons(created.loanId),
      allowedMentions: { parse: [], users: [borrower] },
    });
    q.saveRequestMessage.run(String(requestMessage.channelId), String(requestMessage.id), created.loanId, guildId);

    // Private log copy: deliberately no buttons and no borrower interaction.
    const logMessage = await logChannel.send({
      embeds: [buildLoanEmbed(pendingLoan, 'pending')],
      allowedMentions: { parse: [] },
    });
    q.saveLogMessage.run(String(logMessage.channelId), String(logMessage.id), created.loanId, guildId);
  } catch (error) {
    console.error('[Loans] Could not post the request or log:', error);
    if (requestMessage) {
      await requestMessage.edit({
        embeds: [makeEmbed('Loan Request Cancelled', 'The loan log could not be created, so this request was cancelled.', WARNING_COLOR)],
        components: [],
        allowedMentions: { parse: [] },
      }).catch(() => {});
    }
    db.prepare(`DELETE FROM economy_loans WHERE id = ? AND guild_id = ? AND status = 'pending'`)
      .run(created.loanId, guildId);
    return {
      ok: false,
      message: 'I could not post the loan request and its private log. Check my channel permissions and try again.',
    };
  }

  return {
    ok: true,
    pending: true,
    loan: q.getLoan.get(created.loanId, guildId),
    requestMessage,
  };
}

function acceptLoan(guildId, loanId, borrowerId, now = Date.now()) {
  const acceptTx = db.transaction(() => {
    const loan = q.getPendingForUpdate.get(Number(loanId), String(guildId));
    if (!loan) return { ok: false, message: 'This loan request has already been answered or no longer exists.' };
    if (String(loan.borrower_id) !== String(borrowerId)) {
      return { ok: false, message: 'Only the person receiving this loan can accept it.' };
    }

    const otherLoan = db.prepare(`
      SELECT id, status FROM economy_loans
      WHERE guild_id = ? AND borrower_id = ? AND id != ? AND status IN ('pending', 'active')
      LIMIT 1
    `).get(String(guildId), String(borrowerId), Number(loanId));
    if (otherLoan) {
      return { ok: false, message: 'You already have another pending or active loan.' };
    }
    if (economy.getBalance(guildId, borrowerId) < 0) {
      return { ok: false, message: 'Your Crown balance must be cleared before accepting a loan.' };
    }
    if (economy.getBalance(guildId, loan.lender_id) < Number(loan.principal)) {
      return { ok: false, message: 'The lender no longer has enough Crowns. The request remains pending.' };
    }

    const limits = checkSendLimits(guildId, loan.lender_id, borrowerId, Number(loan.principal), now);
    if (!limits.ok) return { ok: false, message: `${limits.message} The request remains pending.` };

    const removed = economy.removeCrowns(guildId, loan.lender_id, Number(loan.principal), {
      actorId: borrowerId,
      type: 'give',
      reason: `Crowns transferred to user ${borrowerId}`,
      timestamp: Number(now),
    });
    if (!removed) return { ok: false, message: 'The lender no longer has enough Crowns. The request remains pending.' };

    const added = economy.addCrowns(guildId, borrowerId, Number(loan.principal), {
      actorId: loan.lender_id,
      type: 'receive',
      reason: `Crowns received from user ${loan.lender_id}`,
      timestamp: Number(now),
    });
    if (!added) throw new Error(`Could not credit borrower for loan #${loan.id}.`);

    const dueAt = Number(now) + LOAN_TERM_MS;
    const updated = q.updateActive.run(Number(now), dueAt, String(borrowerId), Number(now), Number(loan.id), String(guildId));
    if (updated.changes !== 1) throw new Error(`Could not activate loan #${loan.id}.`);

    return { ok: true, loan: q.getLoan.get(Number(loan.id), String(guildId)) };
  });
  return acceptTx();
}

function declineLoan(guildId, loanId, borrowerId, now = Date.now()) {
  const loan = q.getPendingForUpdate.get(Number(loanId), String(guildId));
  if (!loan) return { ok: false, message: 'This loan request has already been answered or no longer exists.' };
  if (String(loan.borrower_id) !== String(borrowerId)) {
    return { ok: false, message: 'Only the person receiving this loan can decline it.' };
  }
  const result = q.updateDeclined.run(
    String(borrowerId), Number(now), Number(now), Number(loanId), String(guildId)
  );
  if (result.changes !== 1) return { ok: false, message: 'This loan request has already been answered.' };
  return { ok: true, loan: q.getLoan.get(Number(loanId), String(guildId)) };
}

function repayLoan(guildId, borrowerId, lenderId, amount, now = Date.now()) {
  const repayTx = db.transaction(() => {
    const loan = db.prepare(`
      SELECT * FROM economy_loans
      WHERE guild_id = ? AND borrower_id = ? AND lender_id = ? AND status = 'active'
      LIMIT 1
    `).get(String(guildId), String(borrowerId), String(lenderId));
    if (!loan) return { ok: false, message: 'You do not have an active loan from that member.' };
    if (Number(loan.due_at) <= Number(now)) {
      return { ok: false, message: 'The repayment deadline has passed.' };
    }

    const remaining = Number(loan.total_due) - Number(loan.total_paid);
    if (!Number.isSafeInteger(Number(amount)) || Number(amount) <= 0 || amount > remaining) {
      return { ok: false, message: `The remaining amount is ${money(remaining)}.` };
    }
    if (economy.getBalance(guildId, borrowerId) < amount) {
      return { ok: false, message: `You need ${money(amount)} in your wallet.` };
    }

    const removed = economy.removeCrowns(guildId, borrowerId, amount, {
      actorId: borrowerId,
      type: 'loan_repayment',
      reason: `Installment for loan #${loan.id}`,
      timestamp: Number(now),
    });
    if (!removed) return { ok: false, message: 'Your wallet balance changed. Try again.' };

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
    const completed = newTotalPaid >= Number(loan.total_due);

    q.insertPayment.run(
      Number(loan.id), String(guildId), String(borrowerId), String(lenderId),
      Number(amount), principalPart, interestPart, Number(now)
    );
    q.updatePayment.run(
      newTotalPaid,
      newPrincipalPaid,
      completed ? 'repaid' : 'active',
      completed ? Number(now) : null,
      Number(loan.id),
      String(guildId)
    );

    return {
      ok: true,
      amount: Number(amount),
      loan: q.getLoan.get(Number(loan.id), String(guildId)),
      completed,
    };
  });
  return repayTx();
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
    if (parts[1] === 'history' && parts.length === 5) {
      await handleHistoryInteraction(interaction, parts[2], parts[3], Number(parts[4]));
      return;
    }

    if (['accept', 'decline'].includes(parts[1]) && parts.length === 3) {
      if (!interaction.guildId) {
        return interaction.reply({ content: 'Loan requests can only be answered inside their server.', ephemeral: true });
      }

      const loanId = Number(parts[2]);
      const loan = q.getLoan.get(loanId, String(interaction.guildId));
      if (!loan || loan.status !== 'pending') {
        return interaction.reply({ content: 'This loan request has already been answered or no longer exists.', ephemeral: true });
      }
      if (String(interaction.user.id) !== String(loan.borrower_id)) {
        return interaction.reply({ content: 'Only the borrower can accept or decline this loan.', ephemeral: true });
      }

      const result = parts[1] === 'accept'
        ? acceptLoan(interaction.guildId, loanId, interaction.user.id)
        : declineLoan(interaction.guildId, loanId, interaction.user.id);

      if (!result.ok) {
        return interaction.reply({ content: result.message, ephemeral: true });
      }

      await interaction.update({
        embeds: [buildLoanEmbed(result.loan)],
        components: [],
        allowedMentions: { parse: [] },
      });
      // The interaction updated the public request message. Update only the
      // separate private log copy here to avoid editing the request twice.
      await updateLoanMessage(client, result.loan, { updateRequest: false });
      return;
    }
  } catch (error) {
    console.error('[Loans] Button interaction failed:', error);
    const payload = { content: 'Could not process that loan action.', ephemeral: true };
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
  createLoan,
  // Compatibility alias in case another local file still calls the old method.
  createLoanRequest: createLoan,
  acceptLoan,
  declineLoan,
  requestButtons,
  resolveTargetId,
  repayLoan,
  getHistoryPage,
  buildHistoryEmbed,
  historyButtons,
  processOverdueLoans,
  buildLoanEmbed,
  updateLoanMessage,
};

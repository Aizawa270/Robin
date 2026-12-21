
'use strict';

const { EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const path = require('path');

// Load config whether this file is directly in /commands
// or one folder deeper, such as /commands/moderation.
let config = null;

for (const configPath of [
  path.resolve(__dirname, '..', 'config'),
  path.resolve(__dirname, '..', '..', 'config'),
  path.resolve(process.cwd(), 'config'),
]) {
  try {
    config = require(configPath);
    break;
  } catch {}
}

const MAX_CLEAR = 100;
const BULK_DELETE_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const RESPONSE_DELETE_MS = 5000;
const ACCESS_TABLE = 'commandclear_access';

function makeEmbed(title, description, color = 0x5865F2) {
  return new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setDescription(description)
    .setTimestamp();
}

// ============================================================
// BOT OWNER CHECK
// ============================================================

function getBotOwnerIds(client) {
  const ids = new Set();

  if (config?.ownerId) {
    ids.add(String(config.ownerId));
  }

  if (Array.isArray(config?.ownerIds)) {
    for (const id of config.ownerIds) {
      if (id) ids.add(String(id));
    }
  }

  if (client?.ownerId) {
    ids.add(String(client.ownerId));
  }

  if (Array.isArray(client?.ownerIds)) {
    for (const id of client.ownerIds) {
      if (id) ids.add(String(id));
    }
  }

  const envOwners = String(process.env.OWNER_ID || '')
    .split(/[\s,;]+/)
    .map(id => id.trim())
    .filter(Boolean);

  for (const id of envOwners) {
    ids.add(id);
  }

  return ids;
}

function isBotOwner(client, userId) {
  return getBotOwnerIds(client).has(String(userId));
}

// ============================================================
// ACCESS DATABASE
// Uses the same database as purgeaccess/quarantine access.
// ============================================================

function getAccessDB(client) {
  return client?.quarantineDB || null;
}

function ensureAccessTable(db) {
  if (!db || typeof db.exec !== 'function') {
    throw new Error('client.quarantineDB is not initialized.');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS ${ACCESS_TABLE} (
      guild_id TEXT NOT NULL,
      target_type TEXT NOT NULL
        CHECK (target_type IN ('user', 'role')),
      target_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
        DEFAULT (strftime('%s', 'now')),
      PRIMARY KEY (guild_id, target_type, target_id)
    )
  `);
}

// ============================================================
// CHECK GRANTED ACCESS
// ============================================================

function hasCommandClearAccess(db, member) {
  if (!db || !member?.guild?.id || !member?.id) {
    return false;
  }

  ensureAccessTable(db);

  const userGrant = db.prepare(`
    SELECT 1
    FROM ${ACCESS_TABLE}
    WHERE guild_id = ?
      AND target_type = 'user'
      AND target_id = ?
    LIMIT 1
  `).get(member.guild.id, member.id);

  if (userGrant) {
    return true;
  }

  const roleIds = member.roles?.cache?.map(role => role.id) || [];

  if (!roleIds.length) {
    return false;
  }

  const roleLookup = db.prepare(`
    SELECT 1
    FROM ${ACCESS_TABLE}
    WHERE guild_id = ?
      AND target_type = 'role'
      AND target_id = ?
    LIMIT 1
  `);

  return roleIds.some(roleId =>
    Boolean(roleLookup.get(member.guild.id, roleId))
  );
}

// ============================================================
// COMMANDCLEAR PERMISSIONS
// ============================================================

function canUseCommandClear(client, message, db) {
  if (!message?.member || !message?.guild) {
    return false;
  }

  // Original permissions remain unchanged.
  if (isBotOwner(client, message.author.id)) {
    return true;
  }

  if (message.author.id === message.guild.ownerId) {
    return true;
  }

  if (
    message.member.permissions?.has(
      PermissionFlagsBits.Administrator
    )
  ) {
    return true;
  }

  // Additional users and roles can be granted access
  // through the bot-owner-only access manager.
  return hasCommandClearAccess(db, message.member);
}

// ============================================================
// DETECT WHICH COMMAND WAS INVOKED
// Supports both commandclear and commandclearaccess.
// ============================================================

function getInvokedCommandName(message) {
  const firstToken = String(message?.content || '')
    .trim()
    .split(/\s+/)[0]
    ?.toLowerCase();

  if (!firstToken) {
    return '';
  }

  const prefix = String(message.prefix || '').toLowerCase();

  if (prefix && firstToken.startsWith(prefix)) {
    return firstToken.slice(prefix.length);
  }

  return firstToken;
}

// ============================================================
// TEMPORARY EMBEDS
// ============================================================

function scheduleDelete(message, delay = RESPONSE_DELETE_MS) {
  setTimeout(() => {
    message.delete().catch(() => {});
  }, delay).unref?.();
}

async function sendTemporaryEmbed(message, embed) {
  const sent = await message.reply({
    embeds: [embed],
    allowedMentions: {
      parse: [],
      repliedUser: false,
    },
  });

  scheduleDelete(sent);
  return sent;
}

// ============================================================
// RESOLVE USER / ROLE
// ============================================================

async function resolveAccessTarget(message, rawTarget) {
  const mentionedRole = message.mentions?.roles?.first();

  if (mentionedRole) {
    return {
      type: 'role',
      id: mentionedRole.id,
      label: `<@&${mentionedRole.id}>`,
    };
  }

  const mentionedUser = message.mentions?.users?.first();

  if (mentionedUser) {
    return {
      type: 'user',
      id: mentionedUser.id,
      label: `<@${mentionedUser.id}>`,
    };
  }

  const id = String(rawTarget || '')
    .replace(/[<@!&#>]/g, '')
    .trim();

  if (!/^\d{15,22}$/.test(id)) {
    return null;
  }

  const role = await message.guild.roles
    .fetch(id)
    .catch(() => null);

  if (role) {
    return {
      type: 'role',
      id: role.id,
      label: `<@&${role.id}>`,
    };
  }

  const member = await message.guild.members
    .fetch(id)
    .catch(() => null);

  if (member) {
    return {
      type: 'user',
      id: member.id,
      label: `<@${member.id}>`,
    };
  }

  return null;
}

// ============================================================
// COMMANDCLEAR ACCESS MANAGER
// ONLY THE BOT OWNER CAN USE THIS.
// ============================================================

async function handleCommandClearAccess(client, message, args) {
  // Server owners and administrators are NOT allowed here.
  if (!isBotOwner(client, message.author.id)) {
    await sendTemporaryEmbed(
      message,
      makeEmbed(
        'Access Denied',
        'Only the bot owner can manage commandclear access.',
        0xED4245
      )
    );
    return;
  }

  const db = getAccessDB(client);

  if (!db) {
    await sendTemporaryEmbed(
      message,
      makeEmbed(
        'Database Unavailable',
        'The access database is not initialized. Check that client.quarantineDB is set up.',
        0xED4245
      )
    );
    return;
  }

  ensureAccessTable(db);

  const action = String(args[0] || '').toLowerCase();
  const guildId = message.guild.id;

  // ----------------------------------------------------------
  // LIST
  // ----------------------------------------------------------

  if (action === 'list') {
    const rows = db.prepare(`
      SELECT target_type, target_id
      FROM ${ACCESS_TABLE}
      WHERE guild_id = ?
      ORDER BY target_type ASC, created_at ASC, target_id ASC
    `).all(guildId);

    if (!rows.length) {
      await sendTemporaryEmbed(
        message,
        makeEmbed(
          'Commandclear Access',
          'No additional users or roles currently have commandclear access.'
        )
      );
      return;
    }

    const users = rows
      .filter(row => row.target_type === 'user')
      .map(row => `• <@${row.target_id}>`);

    const roles = rows
      .filter(row => row.target_type === 'role')
      .map(row => `• <@&${row.target_id}>`);

    const sections = [];

    if (users.length) {
      sections.push(`**Users**\n${users.join('\n')}`);
    }

    if (roles.length) {
      sections.push(`**Roles**\n${roles.join('\n')}`);
    }

    await sendTemporaryEmbed(
      message,
      makeEmbed(
        'Commandclear Access',
        sections.join('\n\n')
      )
    );

    return;
  }

  // ----------------------------------------------------------
  // VALIDATE ACTION
  // ----------------------------------------------------------

  if (action !== 'add' && action !== 'remove') {
    await sendTemporaryEmbed(
      message,
      makeEmbed(
        'Commandclear Access',
        `Use:\n` +
        `\`${message.prefix}commandclear access add @user\`\n` +
        `\`${message.prefix}commandclear access add @role\`\n` +
        `\`${message.prefix}commandclear access remove @user/@role\`\n` +
        `\`${message.prefix}commandclear access list\``
      )
    );

    return;
  }

  // ----------------------------------------------------------
  // RESOLVE TARGET
  // ----------------------------------------------------------

  const target = await resolveAccessTarget(
    message,
    args[1]
  );

  if (!target) {
    await sendTemporaryEmbed(
      message,
      makeEmbed(
        'Invalid Target',
        'Mention a server member or role, or provide a valid ID.',
        0xED4245
      )
    );

    return;
  }

  // ----------------------------------------------------------
  // ADD ACCESS
  // ----------------------------------------------------------

  if (action === 'add') {
    const result = db.prepare(`
      INSERT OR IGNORE INTO ${ACCESS_TABLE}
        (guild_id, target_type, target_id)
      VALUES (?, ?, ?)
    `).run(
      guildId,
      target.type,
      target.id
    );

    await sendTemporaryEmbed(
      message,
      makeEmbed(
        result.changes
          ? 'Access Granted'
          : 'Already Has Access',

        result.changes
          ? `${target.label} can now use commandclear in this server.`
          : `${target.label} already has commandclear access in this server.`
      )
    );

    return;
  }

  // ----------------------------------------------------------
  // REMOVE ACCESS
  // ----------------------------------------------------------

  const result = db.prepare(`
    DELETE FROM ${ACCESS_TABLE}
    WHERE guild_id = ?
      AND target_type = ?
      AND target_id = ?
  `).run(
    guildId,
    target.type,
    target.id
  );

  await sendTemporaryEmbed(
    message,
    makeEmbed(
      result.changes
        ? 'Access Removed'
        : 'No Access Found',

      result.changes
        ? `${target.label} can no longer use commandclear through this access list.`
        : `${target.label} did not have commandclear access through this access list.`
    )
  );
}

// ============================================================
// MAIN COMMANDCLEAR
// ============================================================

async function executeCommandClear(client, message) {
  const db = getAccessDB(client);

  let allowed = false;

  try {
    allowed = canUseCommandClear(
      client,
      message,
      db
    );
  } catch (error) {
    console.error(
      '[Commandclear] Access check failed:',
      error
    );
  }

  if (!allowed) {
    await sendTemporaryEmbed(
      message,
      makeEmbed(
        'Access Denied',
        'You do not have permission to use commandclear.',
        0xED4245
      )
    );

    return;
  }

  // ----------------------------------------------------------
  // CHECK BOT PERMISSIONS
  // ----------------------------------------------------------

  const me =
    message.guild.members.me ||
    await message.guild.members.fetchMe().catch(() => null);

  const botPermissions = me
    ? message.channel.permissionsFor(me)
    : null;

  if (
    !botPermissions?.has(
      PermissionFlagsBits.ManageMessages
    )
  ) {
    await sendTemporaryEmbed(
      message,
      makeEmbed(
        'Missing Permissions',
        'I need the **Manage Messages** permission in this channel to clear bot messages.',
        0xED4245
      )
    );

    return;
  }

  if (!message.channel?.messages?.fetch) {
    await sendTemporaryEmbed(
      message,
      makeEmbed(
        'Unsupported Channel',
        'I cannot fetch messages in this channel.',
        0xED4245
      )
    );

    return;
  }

  // ----------------------------------------------------------
  // FETCH RECENT MESSAGES
  // ----------------------------------------------------------

  const fetched = await message.channel.messages.fetch({
    limit: MAX_CLEAR,
  });

  // Only bot-authored messages are considered.
  const botMessages = fetched.filter(
    msg => msg.author?.bot
  );

  const cutoff = Date.now() - BULK_DELETE_AGE_MS;

  // Discord bulk deletion cannot remove messages older than 14 days.
  const deletable = botMessages.filter(
    msg => msg.createdTimestamp >= cutoff
  );

  const skipped = botMessages.size - deletable.size;

  let deleted = 0;

  // ----------------------------------------------------------
  // DELETE MESSAGES
  // ----------------------------------------------------------

  if (deletable.size === 1) {
    await deletable.first().delete();
    deleted = 1;
  } else if (deletable.size > 1) {
    const removed = await message.channel.bulkDelete(
      deletable,
      true
    );

    deleted = removed.size;
  }

  // ----------------------------------------------------------
  // RESULT EMBED
  // ----------------------------------------------------------

  let description =
    `Deleted **${deleted}** bot message${deleted === 1 ? '' : 's'}.`;

  if (skipped > 0) {
    description +=
      `\nSkipped **${skipped}** message${skipped === 1 ? '' : 's'} older than 14 days.`;
  }

  if (deleted === 0 && skipped === 0) {
    description =
      'There were no bot messages in the most recent 100 messages.';
  }

  await sendTemporaryEmbed(
    message,
    makeEmbed(
      'Commandclear Complete',
      description
    )
  );
}

// ============================================================
// EXPORT
// ============================================================

module.exports = {
  name: 'commandclear',
  aliases: ['commandclearaccess'],
  category: 'Moderation',
  usage: '[access add/remove/list]',
  description: 'Clears recent bot messages or manages commandclear access.',

  async execute(client, message, args) {
    if (!message?.guild || !message?.author) {
      return;
    }

    const invokedName = getInvokedCommandName(message);

    let accessArgs = args;
    let isAccessCommand =
      invokedName === 'commandclearaccess';

    // Supports:
    // $commandclear access add @user
    // $commandclear access remove @user
    // $commandclear access list

    if (
      String(args?.[0] || '').toLowerCase() === 'access'
    ) {
      isAccessCommand = true;
      accessArgs = args.slice(1);
    }

    if (isAccessCommand) {
      await handleCommandClearAccess(
        client,
        message,
        accessArgs
      );

      return;
    }

    await executeCommandClear(
      client,
      message
    );
  },
};

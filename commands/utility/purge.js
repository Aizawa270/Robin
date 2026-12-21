
const { PermissionFlagsBits, EmbedBuilder } = require('discord.js');
const { resolveUser } = require('../../handlers/universalHelper');

const AUTHORIZED_ROLES = [
  '1432015058959073291', // admins invis
  '1432015105045954651', // manager invis
  '1431651904269848667'  // director
];

const MAX_PURGE = 1000;

// ─────────────────────────────────────────────
// PURGE ACCESS DATABASE
// ─────────────────────────────────────────────

function ensurePurgeAccessTable(client) {
  if (!client.quarantineDB) {
    throw new Error('Quarantine database is not initialized.');
  }

  client.quarantineDB.exec(`
    CREATE TABLE IF NOT EXISTS purge_access (
      guild_id TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      PRIMARY KEY (guild_id, target_type, target_id)
    )
  `);
}

function listPurgeAccess(client, guildId) {
  return client.quarantineDB
    .prepare(`
      SELECT target_type, target_id
      FROM purge_access
      WHERE guild_id = ?
      ORDER BY target_type, target_id
    `)
    .all(guildId);
}

function addPurgeAccess(client, guildId, type, targetId) {
  client.quarantineDB
    .prepare(`
      INSERT OR IGNORE INTO purge_access (guild_id, target_type, target_id)
      VALUES (?, ?, ?)
    `)
    .run(guildId, type, targetId);
}

function removePurgeAccess(client, guildId, type, targetId) {
  client.quarantineDB
    .prepare(`
      DELETE FROM purge_access
      WHERE guild_id = ? AND target_type = ? AND target_id = ?
    `)
    .run(guildId, type, targetId);
}

function hasPurgeAccess(client, guildId, member) {
  const entries = listPurgeAccess(client, guildId);

  return entries.some(entry => {
    if (entry.target_type === 'user') {
      return entry.target_id === member.id;
    }

    if (entry.target_type === 'role') {
      return member.roles.cache.has(entry.target_id);
    }

    return false;
  });
}

// ─────────────────────────────────────────────
// PERMISSIONS
// ─────────────────────────────────────────────

function isAdministrator(member) {
  return member.permissions.has(PermissionFlagsBits.Administrator);
}

function hasAuthorizedRole(member) {
  return AUTHORIZED_ROLES.some(roleId =>
    member.roles.cache.has(roleId)
  );
}

function canUsePurge(client, member) {
  if (!member) return false;

  if (isAdministrator(member)) return true;
  if (hasAuthorizedRole(member)) return true;

  return hasPurgeAccess(client, member.guild.id, member);
}

// ─────────────────────────────────────────────
// ACCESS TARGET RESOLUTION
// ─────────────────────────────────────────────

function resolveRole(guild, input) {
  if (!input) return null;

  const cleaned = String(input).trim().replace(/[<@&>]/g, '');

  return (
    guild.roles.cache.get(cleaned) ||
    guild.roles.cache.find(role =>
      role.name.toLowerCase() === cleaned.toLowerCase()
    ) ||
    null
  );
}

async function parseAccessTarget(message, args) {
  const explicitType = (args[0] || '').toLowerCase();

  let type = null;
  let valueIndex = 0;

  if (explicitType === 'user' || explicitType === 'role') {
    type = explicitType;
    valueIndex = 1;
  }

  const raw = args[valueIndex];

  if (!raw) return null;

  if (type === 'role') {
    const role = resolveRole(message.guild, raw);

    if (!role) return null;

    return {
      type: 'role',
      id: role.id,
      label: `<@&${role.id}>`,
    };
  }

  if (type === 'user') {
    const user = await resolveUser(message.client, message, raw);

    if (!user) return null;

    return {
      type: 'user',
      id: user.id,
      label: `<@${user.id}>`,
    };
  }

  const role = resolveRole(message.guild, raw);

  if (role) {
    return {
      type: 'role',
      id: role.id,
      label: `<@&${role.id}>`,
    };
  }

  const user = await resolveUser(message.client, message, raw);

  if (user) {
    return {
      type: 'user',
      id: user.id,
      label: `<@${user.id}>`,
    };
  }

  return null;
}

// ─────────────────────────────────────────────
// PURGE ACCESS COMMAND
// ─────────────────────────────────────────────

async function handlePurgeAccess(client, message, args) {
  const prefix =
    message.prefix ||
    client.getPrefix(message.guild.id) ||
    '!';

  // Only administrators can manage purge access.
  if (!isAdministrator(message.member)) {
    return message.reply({
      embeds: [
        new EmbedBuilder()
          .setColor('#ef4444')
          .setTitle('Permission Denied')
          .setDescription('Only server administrators can manage purge access.')
      ]
    });
  }

  const sub = (args[0] || '').toLowerCase();

  if (sub === 'list') {
    const entries = listPurgeAccess(client, message.guild.id);

    const roles = entries
      .filter(entry => entry.target_type === 'role')
      .map(entry => `<@&${entry.target_id}>`);

    const users = entries
      .filter(entry => entry.target_type === 'user')
      .map(entry => `<@${entry.target_id}>`);

    const embed = new EmbedBuilder()
      .setColor('#3b82f6')
      .setTitle('Purge Access List')
      .setDescription(
        entries.length
          ? [
              '**Authorized Roles**',
              roles.length ? roles.join('\n') : 'None',
              '',
              '**Authorized Users**',
              users.length ? users.join('\n') : 'None',
            ].join('\n')
          : 'No additional purge access has been configured.'
      )
      .setFooter({ text: `Total entries: ${entries.length}` })
      .setTimestamp();

    return message.reply({ embeds: [embed] });
  }

  if (!['add', 'remove'].includes(sub)) {
    return message.reply({
      embeds: [
        new EmbedBuilder()
          .setColor('#f59e0b')
          .setTitle('Purge Access Usage')
          .setDescription(
            [
              `\`${prefix}purgeaccess add @user/@role\``,
              `\`${prefix}purgeaccess remove @user/@role\``,
              `\`${prefix}purgeaccess list\``,
              '',
              'You can also specify the target type:',
              `\`${prefix}purgeaccess add user @user\``,
              `\`${prefix}purgeaccess add role @role\``,
            ].join('\n')
          )
      ]
    });
  }

  const target = await parseAccessTarget(message, args.slice(1));

  if (!target) {
    return message.reply({
      embeds: [
        new EmbedBuilder()
          .setColor('#f59e0b')
          .setTitle('Invalid Target')
          .setDescription('Please provide a valid server member or role.')
      ]
    });
  }

  if (sub === 'add') {
    addPurgeAccess(
      client,
      message.guild.id,
      target.type,
      target.id
    );

    return message.reply({
      embeds: [
        new EmbedBuilder()
          .setColor('#22c55e')
          .setTitle('Purge Access Added')
          .setDescription(`${target.label} can now use the purge command.`)
          .setTimestamp()
      ]
    });
  }

  removePurgeAccess(
    client,
    message.guild.id,
    target.type,
    target.id
  );

  return message.reply({
    embeds: [
      new EmbedBuilder()
        .setColor('#ef4444')
        .setTitle('Purge Access Removed')
        .setDescription(`${target.label} can no longer use the purge command through this access entry.`)
        .setTimestamp()
    ]
  });
}

// ─────────────────────────────────────────────
// PURGE COMMAND
// ─────────────────────────────────────────────

module.exports = {
  name: 'purge',
  aliases: ['purgeaccess'],
  description: 'Instantly deletes messages (up to 1000).',
  category: 'utility',
  usage: '$purge <amount>',

  async execute(client, message, args) {
    if (!message.guild) return;

    ensurePurgeAccessTable(client);

    const prefix =
      message.prefix ||
      client.getPrefix(message.guild.id) ||
      '!';

    const firstWord = (message.content.trim().split(/\s+/)[0] || '')
      .toLowerCase();

    const trigger = firstWord.startsWith(prefix.toLowerCase())
      ? firstWord.slice(prefix.length)
      : firstWord;

    // Handle $purgeaccess separately.
    if (trigger === 'purgeaccess') {
      return handlePurgeAccess(client, message, args);
    }

    // Permission check.
    if (!canUsePurge(client, message.member)) {
      const embed = new EmbedBuilder()
        .setColor('#ef4444')
        .setTitle('Permission Denied')
        .setDescription('You do not have permission to use this command.');

      return message.reply({ embeds: [embed] });
    }

    // Bot permissions.
    if (
      !message.guild.members.me.permissionsIn(message.channel)
        .has(PermissionFlagsBits.ManageMessages)
    ) {
      return message.reply('I need **Manage Messages** permission.');
    }

    // Validate arguments.
    if (!args[0]) {
      return message.reply(
        `Usage: \`${prefix}purge <1-${MAX_PURGE}>\``
      );
    }

    const amount = Number(args[0]);

    if (!Number.isInteger(amount) || !/^\d+$/.test(args[0])) {
      return message.reply(
        `**${args[0]}** is not a valid number. Usage: \`${prefix}purge <1-${MAX_PURGE}>\``
      );
    }

    if (amount <= 0) {
      return message.reply(
        `Amount must be at least **1**. Usage: \`${prefix}purge <1-${MAX_PURGE}>\``
      );
    }

    if (amount > MAX_PURGE) {
      return message.reply(
        `Maximum purge limit is **${MAX_PURGE}** messages.`
      );
    }

    try {
      // Delete the command message first.
      if (message.deletable) {
        await message.delete().catch(() => {});
      }

      let remaining = amount;
      let totalDeleted = 0;
      let oldMessageCount = 0;

      while (remaining > 0) {
        const fetchLimit = Math.min(remaining, 100);

        try {
          const messages = await message.channel.messages
            .fetch({ limit: fetchLimit })
            .catch(() => null);

          if (!messages || !messages.size) break;

          const deleted = await message.channel
            .bulkDelete(messages, true)
            .catch(err => {
              console.error('Bulk delete error:', err);
              return new Map();
            });

          totalDeleted += deleted.size;
          remaining -= deleted.size;

          // Stop if Discord refuses to delete older messages.
          if (deleted.size < fetchLimit) {
            oldMessageCount = remaining;
            break;
          }

          // Small delay to avoid rate limiting.
          await new Promise(resolve => setTimeout(resolve, 100));

        } catch (fetchErr) {
          console.error('Message fetch error:', fetchErr);
          break;
        }
      }

      // Build the confirmation embed.
      const description = [
        `Successfully deleted **${totalDeleted}** message${totalDeleted !== 1 ? 's' : ''}.`,
        oldMessageCount > 0
          ? `\nSkipped **${oldMessageCount}** message${oldMessageCount !== 1 ? 's' : ''} because Discord does not allow bulk deletion of messages older than 14 days.`
          : null,
      ].filter(Boolean).join('\n');

      const confirmEmbed = new EmbedBuilder()
        .setColor(oldMessageCount > 0 ? '#f59e0b' : '#22c55e')
        .setTitle(oldMessageCount > 0 ? 'Purge Partially Complete' : 'Purge Complete')
        .setDescription(description)
        .setTimestamp();

      const confirm = await message.channel.send({
        embeds: [confirmEmbed],
      });

      // Automatically remove the confirmation after 3 seconds.
      setTimeout(() => {
        confirm.delete().catch(() => {});
      }, 3000);

    } catch (err) {
      console.error('Purge error:', err);

      if (err.code === 50034) {
        return message.channel.send(
          'Some messages are older than 14 days and cannot be deleted.'
        );
      }

      if (err.code === 50013) {
        return message.channel.send(
          'I lack permission to delete messages in this channel.'
        );
      }

      if (err.message?.includes('bulk delete')) {
        return message.channel.send(
          'Bulk delete failed. Try deleting fewer messages at once.'
        );
      }

      return message.channel.send(
        'Failed to purge messages. Check bot permissions.'
      );
    }
  },
};

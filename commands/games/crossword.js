'use strict';

const crossword = require('../../handlers/crosswordEngine');

module.exports = {
  name: 'crossword',
  aliases: [],
  description: 'Play a solo letter-pool crossword puzzle.',
  category: 'games',
  usage: '$crossword start | $crossword end',
  requiresEconomyRegistration: false,

  async execute(client, message, args) {
    if (!message.guild || message.author?.bot) return;

    const subcommand = String(args?.[0] || '').toLowerCase();

    if (subcommand === 'start') {
      return crossword.start(client, message);
    }

    if (subcommand === 'end') {
      return crossword.end(message);
    }

    return message.reply({
      content:
        '**Crossword commands**\n' +
        '`$crossword start` — start a new solo puzzle.\n' +
        '`$crossword end` — end your current puzzle without finishing.',
      allowedMentions: { parse: [] },
    });
  },
};

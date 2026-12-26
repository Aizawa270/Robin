'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const {
  EmbedBuilder,
  AttachmentBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');

const { createCanvas, loadImage } = require('@napi-rs/canvas');

const WORD_BANK = require('../data/crossword/word-bank.json');

const VALID_WORDS = new Set(
  Object.values(WORD_BANK.words || {})
    .flat()
    .map(entry => String(entry?.w || '').trim().toLowerCase())
    .filter(Boolean)
);

// Explicitly allow the words used in the original example puzzle.
for (const word of [
  'hands', 'moscow', 'don', 'must',
  'ohio', 'men', 'set', 'were',
]) {
  VALID_WORDS.add(word);
}

const {
  SLOTS,
  START_NUMBERS,
  cellId,
  generatePuzzle,
  shuffle,
} = require('./crosswordPuzzle');

const BOARD_IMAGE_PATH = path.join(
  __dirname,
  '..',
  'assets',
  'crossword',
  'board.png'
);

const BOARD_FILENAME = 'crossword.png';
const EMBED_COLOR = '#D9887F';
const HINT_LIMIT = 3;

const sessionsById = new Map();
const sessionsByPlayer = new Map();
const clientsWithListener = new WeakSet();

let boardImagePromise = null;

function playerKey(guildId, userId) {
  return `${guildId}:${userId}`;
}

function remainingLetters(session) {
  const letters = [];

  for (const [key, letter] of session.cellLetters.entries()) {
    if (!session.filledCells.has(key)) {
      letters.push(letter);
    }
  }

  return letters;
}

function formatLetterPool(session) {
  const letters = session.displayLetters || remainingLetters(session);

  if (!letters.length) return '`All letters placed`';

  const rows = [];
  for (let i = 0; i < letters.length; i += 5) {
    rows.push(letters.slice(i, i + 5).join('   '));
  }

  return `\`\`\`\n${rows.join('\n')}\n\`\`\``;
}

function buildEmbed(session, state = {}) {
  const complete = Boolean(state.complete);
  const ended = Boolean(state.ended);
  const solvedCount = session.solvedSlots.size;

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(
      complete
        ? 'Crossword Completed'
        : ended
          ? 'Crossword Ended'
          : 'Crossword'
    )
    .setImage(`attachment://${BOARD_FILENAME}`)
    .setFooter({
      text: `Solo crossword · ${session.ownerTag}`,
    });

  if (complete) {
    embed.setDescription(
      `You filled every square and found all **${SLOTS.length} words**!\n\n` +
      `**Guesses:** ${session.attempts}`
    );
  } else if (ended) {
    embed.setDescription(
      `This puzzle was ended before completion.\n\n` +
      `**Words found:** ${solvedCount}/${SLOTS.length}\n` +
      `**Guesses:** ${session.attempts}`
    );
  } else {
    embed.setDescription([
      `**Available letters (${remainingLetters(session).length})**`,
      formatLetterPool(session),
      'Press **Guess word** and enter a valid 3–6 letter word. Placements adjust automatically as crossing words are found.',
      'Shared intersections are handled automatically.',
    ].join('\n\n'));
  }

  embed.addFields(
    {
      name: 'Words',
      value: `${solvedCount}/${SLOTS.length}`,
      inline: true,
    },
    {
      name: 'Guesses',
      value: String(session.attempts),
      inline: true,
    },
    {
      name: 'Difficulty',
      value: session.difficulty,
      inline: true,
    }
  );

  embed.addFields({
    name: 'Hints left',
    value: String(Math.max(0, HINT_LIMIT - (session.hintsUsed || 0))),
    inline: true,
  });

  return embed;
}

function buildComponents(session) {
  const unsolved = SLOTS.filter(slot => !session.solvedSlots.has(slot.id));
  if (!unsolved.length) return [];

  const hintsLeft = Math.max(
    0,
    HINT_LIMIT - Number(session.hintsUsed || 0)
  );

  const guessButton = new ButtonBuilder()
    .setCustomId(`cw:${session.id}:guess`)
    .setLabel('Guess word')
    .setStyle(ButtonStyle.Primary);

  const shuffleButton = new ButtonBuilder()
    .setCustomId(`cw:${session.id}:shuffle`)
    .setLabel('Shuffle letters')
    .setStyle(ButtonStyle.Secondary);

  const hintButton = new ButtonBuilder()
    .setCustomId(`cw:${session.id}:hint`)
    .setLabel(`Hint (${hintsLeft} left)`)
    .setStyle(ButtonStyle.Success)
    .setDisabled(hintsLeft === 0);

  return [
    new ActionRowBuilder().addComponents(
      guessButton,
      shuffleButton,
      hintButton
    ),
  ];
}

async function getBoardImage() {
  if (!fs.existsSync(BOARD_IMAGE_PATH)) {
    throw new Error(
      `Crossword board image is missing: ${BOARD_IMAGE_PATH}`
    );
  }

  if (!boardImagePromise) {
    boardImagePromise = loadImage(BOARD_IMAGE_PATH);
  }

  return boardImagePromise;
}

async function renderBoard(session) {
  const background = await getBoardImage();
  const canvas = createCanvas(background.width, background.height);
  const ctx = canvas.getContext('2d');

  ctx.drawImage(background, 0, 0, background.width, background.height);

  const centerX = col => 145 + (col * 111);
  const centerY = row => 125 + (row * 111);

  // Small slot numbers make the eight answer positions easy to select.
  ctx.save();
  ctx.font = 'bold 19px Arial';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = 'rgba(111, 66, 59, 0.78)';

  for (const marker of START_NUMBERS) {
    ctx.fillText(
      String(marker.number),
      centerX(marker.col) - 35,
      centerY(marker.row) - 35
    );
  }

  // Only letters belonging to correctly solved words are drawn.
  ctx.font = 'bold 64px Arial';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#71423D';
  ctx.shadowColor = 'rgba(255, 255, 255, 0.38)';
  ctx.shadowBlur = 2;

  for (const key of session.filledCells) {
    const [rowText, colText] = key.split(',');
    const row = Number(rowText);
    const col = Number(colText);
    const letter = session.cellLetters.get(key);

    if (!letter) continue;

    ctx.fillText(
      letter,
      centerX(col),
      centerY(row) + 2
    );
  }

  ctx.restore();
  return canvas.toBuffer('image/png');
}

async function editGameMessage(session, state = {}) {
  if (!session.message) return;

  const imageBuffer = await renderBoard(session);
  const attachment = new AttachmentBuilder(imageBuffer, {
    name: BOARD_FILENAME,
  });

  await session.message.edit({
    embeds: [buildEmbed(session, state)],
    files: [attachment],
    attachments: [],
    components: state.complete || state.ended
      ? []
      : buildComponents(session),
  });
}

function removeSession(session) {
  sessionsById.delete(session.id);
  sessionsByPlayer.delete(playerKey(session.guildId, session.userId));
}

function attachInteractionListener(client) {
  if (clientsWithListener.has(client)) return;

  client.on('interactionCreate', async interaction => {
    if (!String(interaction.customId || '').startsWith('cw:')) return;

    try {
      await handleInteraction(interaction);
    } catch (error) {
      console.error('[Crossword] Interaction error:', error);

      if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
        await interaction.reply({
          content: 'Something went wrong with this crossword action.',
          ephemeral: true,
        }).catch(() => {});
      }
    }
  });

  clientsWithListener.add(client);
}

async function replyEphemeral(interaction, content) {
  if (interaction.replied || interaction.deferred) {
    return interaction.followUp({
      content,
      ephemeral: true,
    }).catch(() => {});
  }

  return interaction.reply({
    content,
    ephemeral: true,
  }).catch(() => {});
}

function getSessionForInteraction(interaction, sessionId) {
  const session = sessionsById.get(sessionId);
  if (!session) return null;

  if (interaction.user.id !== session.userId) {
    return { denied: true };
  }

  if (interaction.guildId !== session.guildId) {
    return { denied: true };
  }

  return session;
}

function countLetters(letters) {
  const counts = new Map();

  for (const value of letters) {
    const letter = String(value).toUpperCase();
    counts.set(letter, (counts.get(letter) || 0) + 1);
  }

  return counts;
}

function letterCountsFit(used, available) {
  for (const [letter, count] of used.entries()) {
    if (count > (available.get(letter) || 0)) {
      return false;
    }
  }

  return true;
}

function buildGuessPlacements(session, guesses) {
  const availableCounts = countLetters(
    session.initialCellLetters.values()
  );

  const slotsByLength = new Map();

  for (const slot of SLOTS) {
    if (!slotsByLength.has(slot.cells.length)) {
      slotsByLength.set(slot.cells.length, []);
    }

    slotsByLength.get(slot.cells.length).push(slot);
  }

  // Place words with fewer possible positions first.
  const orderedGuesses = [...guesses].sort((a, b) => {
    const aOptions = (slotsByLength.get(a.length) || []).length;
    const bOptions = (slotsByLength.get(b.length) || []).length;

    return aOptions - bOptions || a.length - b.length;
  });

  const placedLetters = new Map(session.hintedLetters || []);
  const usedSlots = new Set();
  const assignments = new Map();

  function search(index) {
    if (index === orderedGuesses.length) {
      return true;
    }

    const word = orderedGuesses[index];
    const candidates = slotsByLength.get(word.length) || [];

    for (const slot of candidates) {
      if (usedSlots.has(slot.id)) continue;

      const addedKeys = [];
      let compatible = true;

      for (let i = 0; i < slot.cells.length; i += 1) {
        const [row, col] = slot.cells[i];
        const key = cellId(row, col);
        const letter = word[i].toUpperCase();

        if (placedLetters.has(key)) {
          if (placedLetters.get(key) !== letter) {
            compatible = false;
            break;
          }
        } else {
          placedLetters.set(key, letter);
          addedKeys.push(key);
        }
      }

      if (compatible) {
        const usedCounts = countLetters(placedLetters.values());

        if (letterCountsFit(usedCounts, availableCounts)) {
          usedSlots.add(slot.id);
          assignments.set(word, slot.id);

          if (search(index + 1)) {
            return true;
          }

          assignments.delete(word);
          usedSlots.delete(slot.id);
        }
      }

      // Undo this attempted placement before trying another position.
      for (const key of addedKeys) {
        placedLetters.delete(key);
      }
    }

    return false;
  }

  if (!search(0)) return null;

  // Preserve the original unused letter pool, but draw guessed
  // letters in their newly assigned board positions.
  const cellLetters = new Map(session.initialCellLetters);

  for (const [key, letter] of placedLetters.entries()) {
    cellLetters.set(key, letter);
  }

  return {
    cellLetters,
    filledCells: new Set(placedLetters.keys()),
    solvedSlots: new Set(assignments.values()),
    assignments,
  };
}

async function showGuessModal(interaction, session) {
  const modal = new ModalBuilder()
    .setCustomId(`cw:${session.id}:guess`)
    .setTitle('Guess a word');

  const wordInput = new TextInputBuilder()
    .setCustomId('word')
    .setLabel('Enter a 3–6 letter word')
    .setStyle(TextInputStyle.Short)
    .setMinLength(3)
    .setMaxLength(6)
    .setRequired(true)
    .setPlaceholder('Type your guess');

  modal.addComponents(
    new ActionRowBuilder().addComponents(wordInput)
  );

  return interaction.showModal(modal);
}

async function submitGuess(interaction, session) {
  const rawGuess = interaction.fields.getTextInputValue('word') || '';
  const guess = rawGuess.trim().toLowerCase();

  if (!/^[a-z]{3,6}$/.test(guess)) {
    return replyEphemeral(
      interaction,
      'Enter a word containing 3 to 6 English letters.'
    );
  }

  if (!VALID_WORDS.has(guess)) {
    return replyEphemeral(
      interaction,
      'I could not find that word in my word bank. Try another.'
    );
  }

  if (session.guesses.includes(guess)) {
    return replyEphemeral(
      interaction,
      'You already guessed that word!'
    );
  }

  await interaction.deferReply({ ephemeral: true });
  session.attempts += 1;

  const nextGuesses = [...session.guesses, guess];
  const placement = buildGuessPlacements(session, nextGuesses);

  if (!placement) {
    await session.message.edit({
      embeds: [buildEmbed(session)],
      components: buildComponents(session),
    }).catch(() => {});

    return interaction.editReply({
      content: 'That word conflicts with the available letters or existing intersections. Try another word.',
    });
  }

  // Commit the complete, consistent arrangement.
  session.guesses = nextGuesses;
  session.cellLetters = placement.cellLetters;
  session.filledCells = placement.filledCells;
  session.solvedSlots = placement.solvedSlots;
  session.displayLetters = shuffle(remainingLetters(session));

  const complete = session.solvedSlots.size === SLOTS.length;

  try {
    await editGameMessage(session, { complete });
  } catch (error) {
    console.error('[Crossword] Could not update the board image:', error);

    return interaction.editReply({
      content: 'The word was accepted, but I could not refresh the board image. Please contact a server administrator.',
    });
  }

  if (complete) {
    removeSession(session);

    return interaction.editReply({
      content: `You completed the crossword in **${session.attempts} guesses**!`,
    });
  }

  return interaction.editReply({
    content:
      `Correct! **${guess.toUpperCase()}** was placed automatically. ` +
      `**${SLOTS.length - session.solvedSlots.size} words** left.`,
  });
}

async function revealHint(interaction, session) {
  const hintsUsed = Number(session.hintsUsed) || 0;

  if (hintsUsed >= HINT_LIMIT) {
    return replyEphemeral(
      interaction,
      'You have used all 3 hints for this puzzle.'
    );
  }

  // Only choose cells that have not already been revealed or solved.
  const candidates = [...session.cellLetters.entries()]
    .filter(([key]) => !session.filledCells.has(key));

  if (!candidates.length) {
    return replyEphemeral(
      interaction,
      'There are no unrevealed letters left.'
    );
  }

  await interaction.deferReply({ ephemeral: true });

  const [key, letter] = candidates[
    Math.floor(Math.random() * candidates.length)
  ];

  const previousDisplayLetters = Array.isArray(session.displayLetters)
    ? [...session.displayLetters]
    : session.displayLetters;

  session.filledCells.add(key);
  session.hintsUsed = hintsUsed + 1;

  if (!(session.hintedLetters instanceof Map)) {
    session.hintedLetters = new Map();
  }

  session.hintedLetters.set(key, String(letter).toUpperCase());

  // Revealed letters disappear from the available letter pool.
  session.displayLetters = shuffle(remainingLetters(session));

  try {
    await editGameMessage(session);
  } catch (error) {
    console.error('[Crossword] Hint update failed:', error);

    // Restore state if the board image could not be updated.
    session.filledCells.delete(key);
    session.hintsUsed = hintsUsed;
    session.hintedLetters.delete(key);
    session.displayLetters = previousDisplayLetters;

    return interaction.editReply({
      content: 'I could not update the board. Your hint was not consumed.',
    });
  }

  return interaction.editReply({
    content:
      `Hint used! **${String(letter).toUpperCase()}** has been revealed on the board. ` +
      `You have **${HINT_LIMIT - session.hintsUsed} hints** left.`,
  });
}

async function handleInteraction(interaction) {
  const parts = String(interaction.customId || '').split(':');
  if (parts.length < 3 || parts[0] !== 'cw') return;

  const sessionId = parts[1];
  const action = parts[2];
  const session = getSessionForInteraction(interaction, sessionId);

  if (!session) {
    return replyEphemeral(interaction, 'This crossword has ended or expired.');
  }

  if (session.denied) {
    return replyEphemeral(interaction, 'This is someone else’s crossword.');
  }

  if (action === 'hint' && interaction.isButton()) {
    return revealHint(interaction, session);
  }

  if (action === 'guess' && interaction.isButton()) {
    return showGuessModal(interaction, session);
  }

  if (action === 'shuffle' && interaction.isButton()) {
    session.displayLetters = shuffle(remainingLetters(session));

    return interaction.update({
      embeds: [buildEmbed(session)],
      components: buildComponents(session),
    });
  }

  if (action === 'guess' && interaction.isModalSubmit()) {
    return submitGuess(interaction, session);
  }
}

async function start(client, message) {
  if (!message.guild) {
    return message.reply('Crossword can only be played in a server.');
  }

  const key = playerKey(message.guild.id, message.author.id);
  const existing = sessionsByPlayer.get(key);

  if (existing) {
    return message.reply(
      'You already have an active crossword. Use `$crossword end` to abandon it first.'
    );
  }

  if (!fs.existsSync(BOARD_IMAGE_PATH)) {
    console.error('[Crossword] Missing board asset:', BOARD_IMAGE_PATH);
    return message.reply(
      'The crossword board image is missing. Please check the installed crossword assets.'
    );
  }

  let puzzle;
  try {
    puzzle = generatePuzzle();
  } catch (error) {
    console.error('[Crossword] Puzzle generation failed:', error);
    return message.reply(
      'I could not generate a crossword right now. Please try again later.'
    );
  }

  const session = {
    id: randomBytes(5).toString('hex'),
    guildId: message.guild.id,
    userId: message.author.id,
    ownerTag: message.author.tag || message.author.username,
    channelId: message.channel.id,
    message: null,
    difficulty: puzzle.difficulty,
    initialCellLetters: new Map(puzzle.cellLetters),
    cellLetters: new Map(puzzle.cellLetters),
    guesses: [],
    filledCells: new Set(),
    solvedSlots: new Set(),
    displayLetters: puzzle.shuffledLetters,
    hintsUsed: 0,
    hintedLetters: new Map(),
    attempts: 0,
    startedAt: Date.now(),
  };

  attachInteractionListener(client);

  try {
    const imageBuffer = await renderBoard(session);
    const attachment = new AttachmentBuilder(imageBuffer, {
      name: BOARD_FILENAME,
    });

    const gameMessage = await message.reply({
      embeds: [buildEmbed(session)],
      files: [attachment],
      components: buildComponents(session),
      allowedMentions: { parse: [] },
    });

    session.message = gameMessage;
    sessionsById.set(session.id, session);
    sessionsByPlayer.set(key, session);

    return gameMessage;
  } catch (error) {
    console.error('[Crossword] Could not start game:', error);
    return message.reply(
      'I could not start the crossword. Check that the board image and canvas package are installed.'
    ).catch(() => {});
  }
}

async function end(message) {
  if (!message.guild) {
    return message.reply('Crossword can only be played in a server.');
  }

  const key = playerKey(message.guild.id, message.author.id);
  const session = sessionsByPlayer.get(key);

  if (!session) {
    return message.reply('You do not have an active crossword.');
  }

  removeSession(session);

  await session.message?.edit({
    embeds: [buildEmbed(session, { ended: true })],
    components: [],
  }).catch(error => {
    console.warn('[Crossword] Could not mark ended game message:', error?.message || error);
  });

  return message.reply('Your crossword has been ended.');
}

module.exports = {
  start,
  end,
};

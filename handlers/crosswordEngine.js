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
  StringSelectMenuBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');

const { createCanvas, loadImage } = require('@napi-rs/canvas');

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

const sessionsById = new Map();
const sessionsByPlayer = new Map();
const clientsWithListener = new WeakSet();

let boardImagePromise = null;

function playerKey(guildId, userId) {
  return `${guildId}:${userId}`;
}

function getSlot(slotId) {
  return SLOTS.find(slot => slot.id === slotId) || null;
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
  const selectedSlot = getSlot(session.selectedSlot);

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
    const description = [
      `**Available letters (${remainingLetters(session).length})**`,
      formatLetterPool(session),
      'Choose a numbered word slot, then press **Enter word**. There are no clues — find the words from the letter pool.',
      'Letters at shared intersections are used by both words.',
    ];

    if (selectedSlot && !session.solvedSlots.has(selectedSlot.id)) {
      description.splice(
        3,
        0,
        `**Selected:** ${selectedSlot.number} ${selectedSlot.direction} · ${selectedSlot.cells.length} letters`
      );
    }

    embed.setDescription(description.join('\n\n'));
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

  return embed;
}

function buildComponents(session) {
  const unsolved = SLOTS.filter(slot => !session.solvedSlots.has(slot.id));
  if (!unsolved.length) return [];

  const select = new StringSelectMenuBuilder()
    .setCustomId(`cw:${session.id}:slot`)
    .setPlaceholder(
      session.selectedSlot
        ? `Selected: ${getSlot(session.selectedSlot)?.number || ''} ${getSlot(session.selectedSlot)?.direction || ''}`
        : 'Choose a word slot'
    )
    .addOptions(
      unsolved.map(slot => ({
        label: `${slot.number} ${slot.direction} · ${slot.cells.length} letters`,
        value: slot.id,
        description: slot.direction === 'Across'
          ? 'A horizontal word'
          : 'A vertical word',
      }))
    );

  const selectRow = new ActionRowBuilder().addComponents(select);

  const enterButton = new ButtonBuilder()
    .setCustomId(`cw:${session.id}:enter`)
    .setLabel('Enter word')
    .setStyle(ButtonStyle.Primary)
    .setDisabled(
      !session.selectedSlot || session.solvedSlots.has(session.selectedSlot)
    );

  const shuffleButton = new ButtonBuilder()
    .setCustomId(`cw:${session.id}:shuffle`)
    .setLabel('Shuffle letters')
    .setStyle(ButtonStyle.Secondary);

  const actionRow = new ActionRowBuilder().addComponents(
    enterButton,
    shuffleButton
  );

  return [selectRow, actionRow];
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

function canUseRemainingLetters(session, slot, guess) {
  const available = new Map();

  for (const letter of remainingLetters(session)) {
    available.set(letter, (available.get(letter) || 0) + 1);
  }

  const needed = new Map();
  let intersectionsMatch = true;

  slot.cells.forEach(([row, col], index) => {
    const key = cellId(row, col);
    const letter = guess[index];

    if (session.filledCells.has(key)) {
      if (session.cellLetters.get(key) !== letter) {
        intersectionsMatch = false;
      }
      return;
    }

    needed.set(letter, (needed.get(letter) || 0) + 1);
  });

  if (!intersectionsMatch) return false;

  for (const [letter, count] of needed.entries()) {
    if ((available.get(letter) || 0) < count) return false;
  }

  return true;
}

async function showGuessModal(interaction, session) {
  const slot = getSlot(session.selectedSlot);

  if (!slot || session.solvedSlots.has(slot.id)) {
    return replyEphemeral(interaction, 'Choose an unsolved word slot first.');
  }

  const modal = new ModalBuilder()
    .setCustomId(`cw:${session.id}:guess:${slot.id}`)
    .setTitle(`Guess ${slot.number} ${slot.direction}`);

  const wordInput = new TextInputBuilder()
    .setCustomId('word')
    .setLabel(`Enter the ${slot.cells.length}-letter word`)
    .setStyle(TextInputStyle.Short)
    .setMinLength(slot.cells.length)
    .setMaxLength(slot.cells.length)
    .setRequired(true)
    .setPlaceholder('Type your word');

  modal.addComponents(
    new ActionRowBuilder().addComponents(wordInput)
  );

  return interaction.showModal(modal);
}

async function submitGuess(interaction, session, slotId) {
  const slot = getSlot(slotId);
  if (!slot || session.solvedSlots.has(slotId)) {
    return replyEphemeral(interaction, 'That word slot is no longer available.');
  }

  const rawGuess = interaction.fields.getTextInputValue('word') || '';
  const guess = rawGuess.trim().toLowerCase();

  if (!/^[a-z]+$/.test(guess) || guess.length !== slot.cells.length) {
    return replyEphemeral(
      interaction,
      `Enter exactly ${slot.cells.length} letters.`
    );
  }

  await interaction.deferReply({ ephemeral: true });
  session.attempts += 1;

  const correctAnswer = session.answers[slotId];
  const correct = guess === correctAnswer;

  if (!correct || !canUseRemainingLetters(session, slot, guess)) {
    await session.message.edit({
      embeds: [buildEmbed(session)],
      components: buildComponents(session),
    }).catch(() => {});

    return interaction.editReply({
      content: 'Not quite. Try another word.',
    });
  }

  for (const [row, col] of slot.cells) {
    session.filledCells.add(cellId(row, col));
  }

  session.solvedSlots.add(slotId);
  session.selectedSlot = null;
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
    content: `Correct! **${slot.number} ${slot.direction}** is filled. ${SLOTS.length - session.solvedSlots.size} words left.`,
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

  if (action === 'slot' && interaction.isStringSelectMenu()) {
    const slotId = interaction.values[0];
    const slot = getSlot(slotId);

    if (!slot || session.solvedSlots.has(slotId)) {
      return replyEphemeral(interaction, 'Choose an unsolved word slot.');
    }

    session.selectedSlot = slotId;

    return interaction.update({
      embeds: [buildEmbed(session)],
      components: buildComponents(session),
    });
  }

  if (action === 'enter' && interaction.isButton()) {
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
    const slotId = parts[3];
    return submitGuess(interaction, session, slotId);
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
    answers: puzzle.answers,
    cellLetters: puzzle.cellLetters,
    filledCells: new Set(),
    solvedSlots: new Set(),
    selectedSlot: null,
    displayLetters: puzzle.shuffledLetters,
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

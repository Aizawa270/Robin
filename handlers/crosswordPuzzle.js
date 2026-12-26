'use strict';

const fs = require('node:fs');
const path = require('node:path');

const WORD_BANK_PATH = path.join(
  __dirname,
  '..',
  'data',
  'crossword',
  'word-bank.json'
);

const WORD_BANK = JSON.parse(fs.readFileSync(WORD_BANK_PATH, 'utf8'));

// Exact layout from the user's 25-square board image.
// Each cell is [row, column], starting at zero.
const SLOTS = Object.freeze([
  {
    id: 'd1',
    number: 1,
    direction: 'Down',
    cells: [[0, 6], [1, 6], [2, 6]],
  },
  {
    id: 'd2',
    number: 2,
    direction: 'Down',
    cells: [[0, 8], [1, 8], [2, 8], [3, 8]],
  },
  {
    id: 'd3',
    number: 3,
    direction: 'Down',
    cells: [[1, 4], [2, 4], [3, 4], [4, 4]],
  },
  {
    id: 'a4',
    number: 4,
    direction: 'Across',
    cells: [[2, 4], [2, 5], [2, 6], [2, 7], [2, 8]],
  },
  {
    id: 'a5',
    number: 5,
    direction: 'Across',
    cells: [[4, 0], [4, 1], [4, 2], [4, 3], [4, 4], [4, 5]],
  },
  {
    id: 'd5',
    number: 5,
    direction: 'Down',
    cells: [[4, 0], [5, 0], [6, 0]],
  },
  {
    id: 'd6',
    number: 6,
    direction: 'Down',
    cells: [[4, 2], [5, 2], [6, 2]],
  },
  {
    id: 'd7',
    number: 7,
    direction: 'Down',
    cells: [[4, 5], [5, 5], [6, 5], [7, 5]],
  },
]);

const START_NUMBERS = Object.freeze([
  { row: 0, col: 6, number: 1 },
  { row: 0, col: 8, number: 2 },
  { row: 1, col: 4, number: 3 },
  { row: 2, col: 4, number: 4 },
  { row: 4, col: 0, number: 5 },
  { row: 4, col: 2, number: 6 },
  { row: 4, col: 5, number: 7 },
]);

const DIFFICULTIES = Object.freeze([
  { name: 'Easy', minFrequency: 60, weight: 50 },
  { name: 'Normal', minFrequency: 30, weight: 38 },
  { name: 'Hard', minFrequency: 10, weight: 12 },
]);

function cellId(row, col) {
  return `${row},${col}`;
}

function randomItem(items) {
  return items[Math.floor(Math.random() * items.length)];
}

function weightedPick(items, used = new Set()) {
  if (!Array.isArray(items) || items.length === 0) return null;

  const available = items.filter(item => !used.has(item.w));
  if (available.length === 0) return null;

  let totalWeight = 0;
  const weights = available.map(item => {
    const weight = Math.sqrt(Math.max(1, Number(item.f) || 1));
    totalWeight += weight;
    return weight;
  });

  let roll = Math.random() * totalWeight;

  for (let i = 0; i < available.length; i += 1) {
    roll -= weights[i];
    if (roll <= 0) return available[i];
  }

  return available[available.length - 1];
}

function shuffle(items) {
  const copy = [...items];

  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }

  return copy;
}

function buildIndexes(minFrequency) {
  const words = {};

  for (const length of [3, 4, 5, 6]) {
    words[length] = (WORD_BANK.words[String(length)] || [])
      .filter(entry => Number(entry.f) >= minFrequency);
  }

  const threeByFirst = new Map();
  const threeByLast = new Map();
  const fourByFirst = new Map();
  const fourByThird = new Map();
  const fourBySecondAndFourth = new Map();

  for (const entry of words[3]) {
    const first = entry.w[0];
    const last = entry.w[2];

    if (!threeByFirst.has(first)) threeByFirst.set(first, []);
    if (!threeByLast.has(last)) threeByLast.set(last, []);

    threeByFirst.get(first).push(entry);
    threeByLast.get(last).push(entry);
  }

  for (const entry of words[4]) {
    const first = entry.w[0];
    const third = entry.w[2];
    const pattern = `${entry.w[1]}${entry.w[3]}`;

    if (!fourByFirst.has(first)) fourByFirst.set(first, []);
    if (!fourByThird.has(third)) fourByThird.set(third, []);
    if (!fourBySecondAndFourth.has(pattern)) {
      fourBySecondAndFourth.set(pattern, []);
    }

    fourByFirst.get(first).push(entry);
    fourByThird.get(third).push(entry);
    fourBySecondAndFourth.get(pattern).push(entry);
  }

  return {
    words,
    threeByFirst,
    threeByLast,
    fourByFirst,
    fourByThird,
    fourBySecondAndFourth,
  };
}

function fillSolutionCells(answers) {
  const cellLetters = new Map();

  for (const slot of SLOTS) {
    const answer = answers[slot.id];

    if (typeof answer !== 'string' || answer.length !== slot.cells.length) {
      throw new Error(`Invalid answer length for crossword slot ${slot.id}.`);
    }

    slot.cells.forEach(([row, col], index) => {
      const key = cellId(row, col);
      const letter = answer[index].toUpperCase();
      const existing = cellLetters.get(key);

      if (existing && existing !== letter) {
        throw new Error(`Crossword intersection mismatch at ${key}.`);
      }

      cellLetters.set(key, letter);
    });
  }

  if (cellLetters.size !== 25) {
    throw new Error(`Expected 25 crossword cells, generated ${cellLetters.size}.`);
  }

  return cellLetters;
}

function generateForDifficulty(difficulty) {
  const indexes = buildIndexes(difficulty.minFrequency);
  const {
    words,
    threeByFirst,
    threeByLast,
    fourByFirst,
    fourByThird,
    fourBySecondAndFourth,
  } = indexes;

  if ([3, 4, 5, 6].some(length => !words[length]?.length)) {
    return null;
  }

  // The board has two Across answers (5 and 6 letters) and six Down answers.
  // Intersections are solved mathematically, so every generated board fits.
  for (let attempt = 0; attempt < 16000; attempt += 1) {
    const acrossFive = weightedPick(words[5]);
    if (!acrossFive) continue;

    const used = new Set([acrossFive.w]);
    const acrossSix = weightedPick(words[6], used);
    if (!acrossSix) continue;
    used.add(acrossSix.w);

    // Down 3 crosses both Across answers:
    // its second letter equals Across 4's first letter,
    // and its fourth letter equals Across 5's fifth letter.
    const downThreeCandidates = fourBySecondAndFourth.get(
      `${acrossFive.w[0]}${acrossSix.w[4]}`
    );
    const downThree = weightedPick(downThreeCandidates, used);
    if (!downThree) continue;
    used.add(downThree.w);

    // Down 1 ends at Across 4's third letter.
    const downOne = weightedPick(
      threeByLast.get(acrossFive.w[2]),
      used
    );
    if (!downOne) continue;
    used.add(downOne.w);

    // Down 2 crosses the last letter of Across 4 at its third position.
    const downTwo = weightedPick(
      fourByThird.get(acrossFive.w[4]),
      used
    );
    if (!downTwo) continue;
    used.add(downTwo.w);

    // The remaining three Down words start at letters in Across 5.
    const downFive = weightedPick(
      threeByFirst.get(acrossSix.w[0]),
      used
    );
    if (!downFive) continue;
    used.add(downFive.w);

    const downSix = weightedPick(
      threeByFirst.get(acrossSix.w[2]),
      used
    );
    if (!downSix) continue;
    used.add(downSix.w);

    const downSeven = weightedPick(
      fourByFirst.get(acrossSix.w[5]),
      used
    );
    if (!downSeven) continue;
    used.add(downSeven.w);

    const answers = {
      d1: downOne.w,
      d2: downTwo.w,
      d3: downThree.w,
      a4: acrossFive.w,
      a5: acrossSix.w,
      d5: downFive.w,
      d6: downSix.w,
      d7: downSeven.w,
    };

    const cellLetters = fillSolutionCells(answers);

    return {
      difficulty: difficulty.name,
      answers,
      cellLetters,
      shuffledLetters: shuffle([...cellLetters.values()]),
    };
  }

  return null;
}

function generatePuzzle() {
  const roll = Math.random() * 100;
  let selected;

  if (roll < 50) selected = DIFFICULTIES[0];
  else if (roll < 88) selected = DIFFICULTIES[1];
  else selected = DIFFICULTIES[2];

  const ordered = [
    selected,
    ...DIFFICULTIES.filter(item => item.name !== selected.name),
  ];

  for (const difficulty of ordered) {
    const puzzle = generateForDifficulty(difficulty);
    if (puzzle) return puzzle;
  }

  throw new Error(
    'Could not generate a crossword from the current word bank. Check data/crossword/word-bank.json.'
  );
}

module.exports = {
  SLOTS,
  START_NUMBERS,
  cellId,
  generatePuzzle,
  shuffle,
};

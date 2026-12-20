import type { DieFace } from '../engine/types';

export type VoiceCommand = 'undo' | 'clear' | 'submit';

export interface ParsedActionDice {
  faces: DieFace[];
  command: VoiceCommand | null;
}

export interface ParsedCombatDice {
  dice: number[];
  command: VoiceCommand | null;
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function extractCommand(words: string[]): { words: string[]; command: VoiceCommand | null } {
  const remaining: string[] = [];
  let command: VoiceCommand | null = null;
  for (const word of words) {
    if (word === 'submit' || word === 'confirm' || word === 'done') {
      command = 'submit';
    } else if (word === 'clear' || word === 'reset') {
      command = 'clear';
    } else if (word === 'undo' || word === 'back') {
      command = 'undo';
    } else {
      remaining.push(word);
    }
  }
  return { words: remaining, command };
}

export function parseActionDiceTokens(text: string): ParsedActionDice {
  const { words, command } = extractCommand(normalize(text).split(' ').filter(Boolean));
  const faces: DieFace[] = [];

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    const next = words[i + 1];

    if (word === 'army' && (next === 'muster' || next === 'master' || next === 'mustard')) {
      faces.push('armyMuster');
      i += 1;
    } else if ((word === 'muster' || word === 'master' || word === 'mustard') && next === 'army') {
      faces.push('armyMuster');
      i += 1;
    } else if (word === 'character' || word === 'characters') {
      faces.push('character');
    } else if (word === 'army') {
      faces.push('army');
    } else if (word === 'muster' || word === 'master' || word === 'mustard') {
      faces.push('muster');
    } else if (word === 'event' || word === 'events') {
      faces.push('event');
    } else if (word === 'hybrid' || word === 'double' || word === 'both') {
      faces.push('armyMuster');
    } else if (word === 'will' || word === 'west') {
      faces.push('will');
    } else if (word === 'eye' || word === 'sauron') {
      faces.push('eye');
    }
  }

  return { faces, command };
}

const COMBAT_WORD_TO_DIE: Record<string, number> = {
  '1': 1, one: 1, won: 1,
  '2': 2, two: 2, to: 2, too: 2,
  '3': 3, three: 3, tree: 3,
  '4': 4, four: 4, for: 4,
  '5': 5, five: 5,
  '6': 6, six: 6, sex: 6,
};

export function parseCombatDiceTokens(text: string): ParsedCombatDice {
  const { words, command } = extractCommand(normalize(text).split(' ').filter(Boolean));
  const dice: number[] = [];

  for (const word of words) {
    const value = COMBAT_WORD_TO_DIE[word];
    if (value !== undefined) dice.push(value);
  }

  return { dice, command };
}
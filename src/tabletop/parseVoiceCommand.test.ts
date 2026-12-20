import { describe, expect, it } from 'vitest';
import { matchVoiceCommand, normalizeVoiceText, type VoiceCommandCandidate } from './parseVoiceCommand';
import { parseActionDiceTokens, parseCombatDiceTokens } from './parseVoiceDice';

describe('normalizeVoiceText', () => {
  it('lowercases, strips punctuation, and collapses whitespace', () => {
    expect(normalizeVoiceText('  🗺 Open   Map!! ')).toBe('open map');
    expect(normalizeVoiceText('Cancel!')).toBe('cancel');
  });

  it('normalizes STT aliases', () => {
    expect(normalizeVoiceText('master')).toBe('muster');
    expect(normalizeVoiceText('mustard')).toBe('muster');
    expect(normalizeVoiceText('advance rowan')).toBe('advance rohan');
    expect(normalizeVoiceText('advance condor')).toBe('advance gondor');
    expect(normalizeVoiceText('won')).toBe('1');
    expect(normalizeVoiceText('allocate to')).toBe('allocate 2');
    expect(normalizeVoiceText('allocate too')).toBe('allocate 2');
    expect(normalizeVoiceText('tree')).toBe('3');
    expect(normalizeVoiceText('for')).toBe('4');
    expect(normalizeVoiceText('sex')).toBe('6');
  });

  it('does not corrupt words that contain alias substrings', () => {
    expect(normalizeVoiceText('forest')).toBe('forest');
    expect(normalizeVoiceText('condition')).toBe('condition');
  });
});

describe('matchVoiceCommand', () => {
  const commands: VoiceCommandCandidate[] = [
    { id: 'open-map', phrases: ['open map', 'map'] },
    { id: 'show-controls', phrases: ['show controls', 'close map', 'back'] },
    { id: 'pass', phrases: ['pass'] },
    { id: 'move-fellowship', phrases: ['move fellowship', 'move'] },
    { id: 'hide-fellowship', phrases: ['hide fellowship', 'hide'] },
    { id: 'advance-rohan', phrases: ['advance rohan', 'rohan'] },
    { id: 'advance-gondor', phrases: ['advance gondor', 'gondor'] },
    { id: 'allocate-2', phrases: ['allocate 2', '2', 'allocate two', 'two'] },
  ];

  it('returns null for empty transcript or empty commands', () => {
    expect(matchVoiceCommand('', commands)).toBeNull();
    expect(matchVoiceCommand('   ', commands)).toBeNull();
    expect(matchVoiceCommand('pass', [])).toBeNull();
  });

  it('matches exact phrases', () => {
    expect(matchVoiceCommand('pass', commands)).toBe('pass');
    expect(matchVoiceCommand('open map', commands)).toBe('open-map');
    expect(matchVoiceCommand('map', commands)).toBe('open-map');
  });

  it('matches using STT alias normalization in transcript', () => {
    expect(matchVoiceCommand('condor', commands)).toBe('advance-gondor');
    expect(matchVoiceCommand('rowan', commands)).toBe('advance-rohan');
    expect(matchVoiceCommand('advance condor', commands)).toBe('advance-gondor');
    expect(matchVoiceCommand('allocate to', commands)).toBe('allocate-2');
    expect(matchVoiceCommand('allocate too', commands)).toBe('allocate-2');
  });

  it('matches when transcript contains phrase (preferring longest match)', () => {
    expect(matchVoiceCommand('please open map now', commands)).toBe('open-map');
    expect(matchVoiceCommand('i want to move fellowship', commands)).toBe('move-fellowship');
    expect(matchVoiceCommand('can we pass', commands)).toBe('pass');
  });

  it('matches unambiguous token when phrase contains transcript', () => {
    const choices: VoiceCommandCandidate[] = [
      { id: 'retreat-osgiliath', phrases: ['retreat to osgiliath'] },
      { id: 'stand-fight', phrases: ['stand and fight'] },
    ];
    expect(matchVoiceCommand('retreat', choices)).toBe('retreat-osgiliath');
    expect(matchVoiceCommand('stand', choices)).toBe('stand-fight');
  });

  it('returns null when match is ambiguous', () => {
    const ambiguous: VoiceCommandCandidate[] = [
      { id: 'cancel-1', phrases: ['cancel'] },
      { id: 'cancel-2', phrases: ['cancel'] },
    ];
    expect(matchVoiceCommand('cancel', ambiguous)).toBeNull();

    const ambiguousPrefix: VoiceCommandCandidate[] = [
      { id: 'retreat-1', phrases: ['retreat to osgiliath'] },
      { id: 'retreat-2', phrases: ['retreat into siege'] },
    ];
    expect(matchVoiceCommand('retreat', ambiguousPrefix)).toBeNull();
  });
});

describe('parseVoiceDice with muster aliases', () => {
  it('accepts master and mustard as aliases for muster', () => {
    expect(parseActionDiceTokens('muster').faces).toEqual(['muster']);
    expect(parseActionDiceTokens('master').faces).toEqual(['muster']);
    expect(parseActionDiceTokens('mustard').faces).toEqual(['muster']);
  });

  it('accepts army master and army mustard as aliases for armyMuster', () => {
    expect(parseActionDiceTokens('army muster').faces).toEqual(['armyMuster']);
    expect(parseActionDiceTokens('army master').faces).toEqual(['armyMuster']);
    expect(parseActionDiceTokens('army mustard').faces).toEqual(['armyMuster']);
    expect(parseActionDiceTokens('muster army').faces).toEqual(['armyMuster']);
    expect(parseActionDiceTokens('master army').faces).toEqual(['armyMuster']);
    expect(parseActionDiceTokens('mustard army').faces).toEqual(['armyMuster']);
  });

  it('parses combat dice words including won, to/too, tree, for, sex', () => {
    expect(parseCombatDiceTokens('won to tree for five sex').dice).toEqual([1, 2, 3, 4, 5, 6]);
    expect(parseCombatDiceTokens('one too three four five six').dice).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

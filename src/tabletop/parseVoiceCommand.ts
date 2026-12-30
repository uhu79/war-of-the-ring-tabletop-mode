export interface VoiceCommandCandidate {
  id: string;
  phrases: string[];
}

const STT_ALIASES: Record<string, string> = {
  // Action dice faces
  master: 'muster',
  mustard: 'muster',
  mister: 'muster',
  musters: 'muster',
  characters: 'character',
  char: 'character',
  armies: 'army',
  events: 'event',
  well: 'will',
  wheel: 'will',
  i: 'eye',
  aye: 'eye',
  hybrid: 'armymuster',

  // Nations
  rowan: 'rohan',
  roan: 'rohan',
  condor: 'gondor',
  gander: 'gondor',
  gonor: 'gondor',
  dwarf: 'dwarves',
  dwarfs: 'dwarves',
  wharf: 'dwarves',
  elf: 'elves',
  elvs: 'elves',
  elvish: 'elves',
  isenguard: 'isengard',
  isengart: 'isengard',
  eisengard: 'isengard',
  saurons: 'sauron',
  sauran: 'sauron',
  soron: 'sauron',
  southrons: 'southrons',
  easterlings: 'easterlings',
  easterling: 'easterlings',
  harad: 'southrons',
  norf: 'north',
  norse: 'north',

  // Companions & key terms
  gandolph: 'gandalf',
  gandoff: 'gandalf',
  aragorn: 'strider',
  striders: 'strider',
  frodo: 'frodo',
  legolas: 'legolas',
  gimli: 'gimli',
  boromir: 'boromir',
  merry: 'merry',
  mary: 'merry',
  marry: 'merry',
  pippin: 'pippin',
  pipin: 'pippin',
  gollum: 'gollum',
  golem: 'gollum',
  column: 'gollum',
  sarumon: 'saruman',
  saruman: 'saruman',
  mordor: 'mordor',
  murder: 'mordor',
  mortar: 'mordor',
  more: 'mordor',
  fellow: 'fellowship',
  hunt: 'hunt',
  hunter: 'hunt',
  haunt: 'hunt',
  nazgul: 'nazgul',
  nazguls: 'nazgul',

  // Common commands & phase words
  and: 'end',
  passed: 'pass',
  past: 'pass',
  path: 'pass',
  plays: 'play',
  place: 'play',
  high: 'hide',
  height: 'hide',
  heidi: 'hide',
  drove: 'draw',
  raw: 'draw',
  drawer: 'draw',
  discarded: 'discard',
  cancel: 'cancel',
  council: 'cancel',
  undo: 'undo',
  okay: 'ok',
  matches: 'matches',
  match: 'matches',

  // Dice numbers (1–6)
  won: '1',
  one: '1',
  to: '2',
  too: '2',
  two: '2',
  tree: '3',
  three: '3',
  free: '3',
  for: '4',
  four: '4',
  fore: '4',
  five: '5',
  fife: '5',
  sex: '6',
  six: '6',
  sicks: '6',
};

export function normalizeVoiceText(text: string): string {
  const stripped = text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!stripped) return '';
  const tokens = stripped.split(' ').filter(Boolean);
  const mapped = tokens.map((token) => STT_ALIASES[token] ?? token);
  return mapped.join(' ');
}

function hasTokenMatch(container: string, target: string): boolean {
  return container === target || (' ' + container + ' ').includes(' ' + target + ' ');
}

function levenshtein(a: string, b: string): number {
    const m = a.length;
    const n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;
    const prev = new Array<number>(n + 1);
    const curr = new Array<number>(n + 1);
    for (let j = 0; j <= n; j += 1) prev[j] = j;
    for (let i = 1; i <= m; i += 1) {
      curr[0] = i;
      for (let j = 1; j <= n; j += 1) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      }
      for (let j = 0; j <= n; j += 1) prev[j] = curr[j]!;
    }
    return prev[n]!;
  }

function similarity(a: string, b: string): number {
    const maxLen = Math.max(a.length, b.length);
    if (maxLen === 0) return 1;
    return 1 - levenshtein(a, b) / maxLen;
}

export function matchVoiceCommand(transcript: string, commands: VoiceCommandCandidate[]): string | null {
  const normalizedTranscript = normalizeVoiceText(transcript);
  if (!normalizedTranscript || commands.length === 0) return null;

  // Normalize candidate phrases upfront
  const normalizedCommands = commands.map((cmd) => ({
    id: cmd.id,
    phrases: cmd.phrases.map(normalizeVoiceText).filter(Boolean),
  }));

  // Tier 1: Exact phrase match (transcript === phrase)
  const exactMatches = new Set<string>();
  for (const cmd of normalizedCommands) {
    for (const phrase of cmd.phrases) {
      if (phrase === normalizedTranscript) {
        exactMatches.add(cmd.id);
      }
    }
  }
  if (exactMatches.size === 1) {
    return Array.from(exactMatches)[0]!;
  }
  if (exactMatches.size > 1) {
    return null;
  }

  // Tier 2: Substring/token match where transcript contains phrase (prefer longest matching phrase)
  interface SubstringMatch {
    id: string;
    phrase: string;
  }
  const containedMatches: SubstringMatch[] = [];
  for (const cmd of normalizedCommands) {
    for (const phrase of cmd.phrases) {
      if (hasTokenMatch(normalizedTranscript, phrase)) {
        containedMatches.push({ id: cmd.id, phrase });
      }
    }
  }

  if (containedMatches.length > 0) {
    let maxLength = 0;
    for (const m of containedMatches) {
      if (m.phrase.length > maxLength) {
        maxLength = m.phrase.length;
      }
    }
    const longestMatches = containedMatches.filter((m) => m.phrase.length === maxLength);
    const uniqueIds = new Set(longestMatches.map((m) => m.id));
    if (uniqueIds.size === 1) {
      return Array.from(uniqueIds)[0]!;
    }
    return null;
  }

  // Tier 3: Substring/token match where phrase contains transcript (unambiguous token match)
  const prefixMatches: SubstringMatch[] = [];
  for (const cmd of normalizedCommands) {
    for (const phrase of cmd.phrases) {
      if (hasTokenMatch(phrase, normalizedTranscript)) {
        prefixMatches.push({ id: cmd.id, phrase });
      }
    }
  }

  if (prefixMatches.length > 0) {
    const uniqueIds = new Set(prefixMatches.map((m) => m.id));
    if (uniqueIds.size === 1) {
      return Array.from(uniqueIds)[0]!;
    }
    return null;
  }

  // Tier 4: Fuzzy match against currently legal commands (handles vowel/STT slips like "e" vs "a")
  let bestScore = 0;
  let bestId: string | null = null;
  let tied = false;

  for (const cmd of normalizedCommands) {
    let cmdBest = 0;
    for (const phrase of cmd.phrases) {
      // Compare full phrase similarity
      const fullScore = similarity(normalizedTranscript, phrase);
      if (fullScore > cmdBest) cmdBest = fullScore;
    }
    if (cmdBest > bestScore) {
      bestScore = cmdBest;
      bestId = cmd.id;
      tied = false;
    } else if (cmdBest === bestScore && cmd.id !== bestId) {
      tied = true;
    }
  }

  // Require >= 0.72 similarity (e.g. "and phase" vs "end phase" = 0.89, "mister" vs "muster" = 0.83)
  if (!tied && bestId !== null && bestScore >= 0.72) {
    return bestId;
  }

  return null;
}

const CARD_STOPWORDS = new Set([
  'with',
  'from',
  'that',
  'this',
  'into',
  'your',
  'when',
  'will',
  'card',
]);

export function buildCardVoiceCandidates(
  cards: { id: string; name: string }[],
  verb: 'play' | 'discard',
): VoiceCommandCandidate[] {
  const cardWordSets = cards.map((card) => {
    const norm = normalizeVoiceText(card.name);
    const tokens = norm ? norm.split(' ') : [];
    return new Set(tokens.filter((w) => w.length >= 4 && !CARD_STOPWORDS.has(w)));
  });

  const wordCounts = new Map<string, number>();
  for (const wordSet of cardWordSets) {
    for (const word of wordSet) {
      wordCounts.set(word, (wordCounts.get(word) ?? 0) + 1);
    }
  }

  return cards.map((card, i) => {
    const phrases = new Set<string>();
    const normTitle = normalizeVoiceText(card.name);
    if (normTitle) {
      phrases.add(normTitle);
      phrases.add(`${verb} ${normTitle}`);
      const strippedTitle = normTitle.replace(/^(the|a|an)\s+/, '');
      if (strippedTitle && strippedTitle !== normTitle) {
        phrases.add(strippedTitle);
        phrases.add(`${verb} ${strippedTitle}`);
      }
    }
    phrases.add(`${verb} card ${i + 1}`);
    phrases.add(`card ${i + 1}`);

    const wordSet = cardWordSets[i];
    if (wordSet) {
      for (const word of wordSet) {
        if (wordCounts.get(word) === 1) {
          phrases.add(word);
        }
      }
    }

    return {
      id: card.id,
      phrases: Array.from(phrases),
    };
  });
}


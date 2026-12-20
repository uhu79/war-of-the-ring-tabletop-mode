export interface VoiceCommandCandidate {
  id: string;
  phrases: string[];
}

const STT_ALIASES: Record<string, string> = {
  master: 'muster',
  mustard: 'muster',
  rowan: 'rohan',
  condor: 'gondor',
  dwarf: 'dwarves',
  dwarfs: 'dwarves',
  elf: 'elves',
  won: '1',
  to: '2',
  too: '2',
  tree: '3',
  for: '4',
  sex: '6',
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


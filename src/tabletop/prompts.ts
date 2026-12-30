import type { Deck, Side } from '../engine/types';

export interface ScanCardPrompt {
  id: string;
  kind: 'scan_card';
  side: Side;
  deck: Deck;
  blind: boolean;
  label: string;
  step?: string;
  mismatch?: {
    playedId: string;
    playedName: string;
    deck: Deck;
  };
}

export interface AiPlayedSlotPrompt {
  id: string;
  kind: 'ai_played_slot';
  side: Side;
  slotIndex: number;
  cardId: string;
  cardName: string;
  deck: Deck;
  label: string;
}

export interface RollActionDicePrompt {
  id: string;
  kind: 'roll_action_dice';
  side: Side;
  count: number;
  label: string;
}

export interface RollCombatDicePrompt {
  id: string;
  kind: 'roll_combat_dice';
  side: Side;
  count: number;
  label: string;
}

export interface RollGenericDicePrompt {
  id: string;
  kind: 'roll_generic_dice';
  event: 'eventDice' | 'combatCardDice';
  count: number;
  label: string;
}

export interface PickRandomPrompt {
  id: string;
  kind: 'pick_random';
  event: 'randomCompanion' | 'randomCard';
  options: string[];
  label: string;
}

export type TabletopPrompt = ScanCardPrompt | AiPlayedSlotPrompt | RollActionDicePrompt | RollCombatDicePrompt | RollGenericDicePrompt | PickRandomPrompt;

const promptQueue: TabletopPrompt[] = [];
const seenPromptIds = new Set<string>();
const listeners = new Set<() => void>();
let clearHandler: (() => void) | null = null;
let aiPlayedSlotSeq = 0;

function publish(): void {
  for (const listener of listeners) listener();
}

export function getActivePrompt(): TabletopPrompt | null {
  return promptQueue[0] ?? null;
}

export function getPromptQueueCount(): number {
  return Math.max(0, promptQueue.length - 1);
}

export function getPendingAiPlayedCardIds(): string[] {
  return promptQueue
    .filter((prompt): prompt is AiPlayedSlotPrompt => prompt.kind === 'ai_played_slot')
    .map((prompt) => prompt.cardId);
}

export function hasSeenPromptId(promptId: string): boolean {
  return seenPromptIds.has(promptId);
}

export function setPromptClearHandler(handler: (() => void) | null): void {
  clearHandler = handler;
}

export function subscribePrompts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function buildRollGenericDicePrompt(
  event: 'eventDice' | 'combatCardDice',
  count: number,
  id: string,
): RollGenericDicePrompt {
  const label = event === 'combatCardDice'
    ? `Combat Card — Roll ${count} physical d6`
    : `Event Card — Roll ${count} physical d6`;
  return { id, kind: 'roll_generic_dice', event, count, label };
}

export function buildPickRandomPrompt(
  event: 'randomCompanion' | 'randomCard',
  options: string[],
  id: string,
): PickRandomPrompt {
  const label = event === 'randomCompanion'
    ? 'Draw 1 physical Companion token at random — which one did you draw?'
    : 'AI forces 1 random card discard — which card did you draw physically?';
  return { id, kind: 'pick_random', event, options, label };
}

export function setPromptQueue(prompts: TabletopPrompt[]): void {
  promptQueue.length = 0;
  for (const prompt of prompts) {
    if (seenPromptIds.has(prompt.id)) continue;
    seenPromptIds.add(prompt.id);
    promptQueue.push({ ...prompt });
  }
  publish();
}

export function enqueuePrompt(prompt: TabletopPrompt): void {
  if (seenPromptIds.has(prompt.id)) return;
  seenPromptIds.add(prompt.id);
  promptQueue.push({ ...prompt });
  publish();
}

export function replaceActivePrompt(prompt: TabletopPrompt): void {
  if (promptQueue.length === 0) return;
  if (seenPromptIds.has(prompt.id) && promptQueue[0]?.id !== prompt.id) return;
  seenPromptIds.add(prompt.id);
  promptQueue[0] = { ...prompt };
  publish();
}

export function hasQueuedHandSyncWizard(): boolean {
  return promptQueue.some((prompt) =>
    prompt.kind === 'scan_card' && (prompt.id.startsWith('opening-') || prompt.id.startsWith('recover-draw-')));
}

export function hasQueuedPrompt(predicate: (prompt: TabletopPrompt) => boolean): boolean {
  return promptQueue.some(predicate);
}

export function advancePrompt(): TabletopPrompt | null {
  promptQueue.shift();
  publish();
  return getActivePrompt();
}

export function clearPrompts(): void {
  promptQueue.length = 0;
  seenPromptIds.clear();
  aiPlayedSlotSeq = 0;
  clearHandler?.();
  publish();
}

export function buildOpeningHandPrompts(aiSide: Side): TabletopPrompt[] {
  const humanSide: Side = aiSide === 'fp' ? 'shadow' : 'fp';
  const steps: ScanCardPrompt[] = [
    { id: 'opening-ai-character', kind: 'scan_card', side: aiSide, deck: 'character', blind: true, label: 'Scan 1 AI Character Event card (blind)', step: '1/4' },
    { id: 'opening-ai-strategy', kind: 'scan_card', side: aiSide, deck: 'strategy', blind: true, label: 'Scan 1 AI Strategy Event card (blind)', step: '2/4' },
    { id: 'opening-human-character', kind: 'scan_card', side: humanSide, deck: 'character', blind: false, label: 'Scan 1 Human Character Event card', step: '3/4' },
    { id: 'opening-human-strategy', kind: 'scan_card', side: humanSide, deck: 'strategy', blind: false, label: 'Scan 1 Human Strategy Event card', step: '4/4' },
  ];
  return steps;
}

export function buildRecoverDrawPrompts(
  aiSide: Side,
  turn: number,
  drawnSlots?: ReadonlySet<string>,
): TabletopPrompt[] {
  const humanSide: Side = aiSide === 'fp' ? 'shadow' : 'fp';
  const humanLabel = humanSide === 'fp' ? 'Free Peoples' : 'Shadow';
  const humanTag = humanSide === 'fp' ? 'fp' : 'shadow';
  const candidates: Omit<ScanCardPrompt, 'step'>[] = [
    { id: `recover-draw-${turn}-ai-character`, kind: 'scan_card', side: aiSide, deck: 'character', blind: true, label: 'Scan 1 AI Character Event card (blind)' },
    { id: `recover-draw-${turn}-ai-strategy`, kind: 'scan_card', side: aiSide, deck: 'strategy', blind: true, label: 'Scan 1 AI Strategy Event card (blind)' },
    { id: `recover-draw-${turn}-${humanTag}-character`, kind: 'scan_card', side: humanSide, deck: 'character', blind: false, label: `Scan 1 ${humanLabel} Character Event card` },
    { id: `recover-draw-${turn}-${humanTag}-strategy`, kind: 'scan_card', side: humanSide, deck: 'strategy', blind: false, label: `Scan 1 ${humanLabel} Strategy Event card` },
  ];
  const filtered = drawnSlots
    ? candidates.filter((step) => drawnSlots.has(`${step.side}:${step.deck}`))
    : candidates;
  const total = filtered.length;
  return filtered.map((step, idx) => ({ ...step, step: `${idx + 1}/${total}` }));
}

export function buildMidTurnDrawPrompt(side: Side, deck: Deck, id: string, blind: boolean): TabletopPrompt {
  return {
    id,
    kind: 'scan_card',
    side,
    deck,
    blind,
    label: `Scan ${blind ? 'AI' : side === 'fp' ? 'Free Peoples' : 'Shadow'} ${deck === 'character' ? 'Character' : 'Strategy'} Event card`,
    step: '1/1',
  };
}

export function buildHumanCardFixPrompt(
  side: Side,
  cardId: string,
  cardName: string,
  deck: Deck,
): ScanCardPrompt {
  const sideLabel = side === 'fp' ? 'FP' : 'Shadow';
  return {
    id: `${side}-fix-${Date.now()}-${cardId}`,
    kind: 'scan_card',
    side,
    deck,
    blind: false,
    label: `Fix ${sideLabel} Card — Scan the actual physical card you hold instead of "${cardName}"`,
    mismatch: {
      playedId: cardId,
      playedName: cardName,
      deck,
    },
  };
}

export function buildAiPlayedSlotPrompt(
  side: Side,
  slotIndex: number,
  cardId: string,
  cardName: string,
  deck: Deck,
  verb: 'played' | 'discarded' = 'played',
): TabletopPrompt {
  return {
    id: `ai-played-slot-${++aiPlayedSlotSeq}-${slotIndex}-${cardId}`,
    kind: 'ai_played_slot',
    side,
    slotIndex,
    cardId,
    cardName,
    deck,
    label: `AI ${verb} Slot #${slotIndex + 1} (${slotIndex + 1} from left) — ${cardName}. Pull it from the AI's hand and slide remaining cards left.`,
  };
}

export function buildRollActionDicePrompt(side: Side, count: number, id: string): RollActionDicePrompt {
  return {
    id,
    kind: 'roll_action_dice',
    side,
    count,
    label: `Roll ${count} Action ${count === 1 ? 'die' : 'dice'} for ${side === 'fp' ? 'Free Peoples' : 'Shadow'}`,
  };
}

export function buildRollCombatDicePrompt(side: Side, count: number, id: string): RollCombatDicePrompt {
  return {
    id,
    kind: 'roll_combat_dice',
    side,
    count,
    label: `Roll ${count} Combat ${count === 1 ? 'die' : 'dice'} for ${side === 'fp' ? 'Free Peoples' : 'Shadow'}`,
  };
}

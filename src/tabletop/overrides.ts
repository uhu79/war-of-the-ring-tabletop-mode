import { EVENT_BY_ID } from '../engine/data';
import type { Deck, DieFace, GameState, Side } from '../engine/types';
import {
  advancePrompt,
  buildAiPlayedSlotPrompt,
  enqueuePrompt,
  getActivePrompt,
  getPendingAiPlayedCardIds,
} from './prompts';
import { setRngInterceptor, type RandomEvent } from '../engine/rng';
import type { Rng } from 'digital-boardgame-framework';

export type PendingRngRequest =
  | { kind: 'dice'; event: 'eventDice' | 'combatCardDice'; count: number }
  | { kind: 'pick'; event: 'randomCompanion' | 'randomCard'; options: string[] };

const rngDiceQueue: number[] = [];
const rngPickQueue: string[] = [];
let capturingRngRequests = false;
let capturedRngRequests: PendingRngRequest[] = [];

export function queueRngDice(dice: readonly number[]): void {
  if (!isD6(dice)) throw new Error('Dice must be values from 1 to 6.');
  rngDiceQueue.push(...dice);
}

export function queueRngPick(value: string): void {
  if (!value) throw new Error('Pick value cannot be empty.');
  rngPickQueue.push(value);
}

export function beginRngCapture(): void {
  capturingRngRequests = true;
  capturedRngRequests = [];
}

export function endRngCapture(): PendingRngRequest[] {
  capturingRngRequests = false;
  const out = capturedRngRequests;
  capturedRngRequests = [];
  return out;
}

function recordDiceRequest(event: 'eventDice' | 'combatCardDice'): void {
  const last = capturedRngRequests[capturedRngRequests.length - 1];
  if (last && last.kind === 'dice' && last.event === event) {
    last.count++;
  } else {
    capturedRngRequests.push({ kind: 'dice', event, count: 1 });
  }
}

export function installTabletopRngInterceptor(): void {
  setRngInterceptor((event: RandomEvent, baseRng: Rng): Rng => {
    if (!tabletopOverrideQueue.enabled) return baseRng;

    if (event === 'eventDice' || event === 'combatCardDice') {
      return new Proxy(baseRng, {
        get(target, prop, receiver) {
          if (prop === 'rollDie') {
            return (sides: number): number => {
              if (sides === 6 && rngDiceQueue.length > 0) {
                return rngDiceQueue.shift()!;
              }
              if (capturingRngRequests && sides === 6) {
                recordDiceRequest(event);
              }
              return target.rollDie(sides);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    }

    if (event === 'randomCompanion' || event === 'randomCard') {
      return new Proxy(baseRng, {
        get(target, prop, receiver) {
          if (prop === 'pick') {
            return <T>(arr: readonly T[]): T => {
              if (rngPickQueue.length > 0) {
                const wanted = rngPickQueue.shift()!;
                const match = arr.find((item) => String(item) === wanted);
                if (match !== undefined) return match;
              }
              if (capturingRngRequests && arr.length > 0) {
                capturedRngRequests.push({
                  kind: 'pick',
                  event,
                  options: arr.map((item) => String(item)),
                });
              }
              return target.pick(arr);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    }

    return baseRng;
  });
}  

export type TileRef = { std: number } | { spec: string };

export interface TabletopScanEvent {
  mode: 'ai_draw' | 'public_play';
  scanner_id: string;
  engine_id: string;
  engine_kind: string;
  score: number;
  timestamp: string;
}

interface ActionRollOverride { side: Side; count: number; dice: DieFace[] }
interface HuntRollOverride { level: number; rerolls: number; dice: number[]; rerollDice: number[] }
interface CombatRollOverride { side: Side; count: number; dice: number[]; rerolls: number[]; promptId?: string }
interface CardDrawOverride { side: Side; deck: Deck; cardId: string; promptId?: string }
type RecoverDraws = Partial<Record<Side, Partial<Record<Deck, string>>>>;
interface PendingDrawSwap { side: Side; deck: Deck; placeholderId: string }
type PhysicalActionRollApplier = (promptId: string, side: Side, dice: readonly DieFace[]) => void;
type PhysicalCombatRollQueuedHandler = (promptId: string) => void;

export interface PhysicalDiceConfig {
  actionDice: { human: boolean; ai: boolean };
  combatDice: { human: boolean; ai: boolean };
}

export interface TabletopOverrideQueue {
  enabled: boolean;
  actionRolls: ActionRollOverride[];
  huntTiles: TileRef[];
  huntRolls: HuntRollOverride[];
  combatRolls: CombatRollOverride[];
  cardDraws: CardDrawOverride[];
}

export type TabletopOverrideQueueSnapshot = Pick<
  TabletopOverrideQueue,
  'actionRolls' | 'huntTiles' | 'huntRolls' | 'combatRolls' | 'cardDraws'
> & {
  rngDiceQueue: number[];
  rngPickQueue: string[];
};

let physicalDiceConfig: PhysicalDiceConfig = {
  actionDice: { human: true, ai: false },
  combatDice: { human: true, ai: false },
};
let physicalActionRollApplier: PhysicalActionRollApplier | null = null;
let physicalCombatRollQueuedHandler: PhysicalCombatRollQueuedHandler | null = null;

export interface OpeningHandResyncResult {
  synced: number;
  missing: number;
}

export interface ScanIngestResult {
  accepted: number;
  warning: string | null;
}

export const tabletopOverrideQueue: TabletopOverrideQueue = {
  enabled: false,
  actionRolls: [],
  huntTiles: [],
  huntRolls: [],
  combatRolls: [],
  cardDraws: [],
};

export function getPhysicalDiceConfig(): PhysicalDiceConfig {
  return {
    actionDice: { ...physicalDiceConfig.actionDice },
    combatDice: { ...physicalDiceConfig.combatDice },
  };
}

export function setPhysicalDiceConfig(config: PhysicalDiceConfig): void {
  physicalDiceConfig = {
    actionDice: { ...config.actionDice },
    combatDice: { ...config.combatDice },
  };
}

export function setPhysicalActionRollApplier(applier: PhysicalActionRollApplier | null): void {
  physicalActionRollApplier = applier;
}

export function applyPhysicalActionRoll(promptId: string, side: Side, dice: readonly DieFace[]): void {
  if (!validForSide(side, dice)) throw new Error('Invalid tabletop action-die faces for side');
  if (!physicalActionRollApplier) throw new Error('No local game is available to apply this Action Dice roll.');
  physicalActionRollApplier(promptId, side, dice);
}

export function setPhysicalCombatRollQueuedHandler(handler: PhysicalCombatRollQueuedHandler | null): void {
  physicalCombatRollQueuedHandler = handler;
}

export function snapshotTabletopOverrideQueue(): TabletopOverrideQueueSnapshot {
  return {
    actionRolls: tabletopOverrideQueue.actionRolls.map((roll) => ({ ...roll, dice: [...roll.dice] })),
    huntTiles: tabletopOverrideQueue.huntTiles.map((tile) => ({ ...tile })),
    huntRolls: tabletopOverrideQueue.huntRolls.map((roll) => ({
      ...roll, dice: [...roll.dice], rerollDice: [...roll.rerollDice],
    })),
    combatRolls: tabletopOverrideQueue.combatRolls.map((roll) => ({
      ...roll, dice: [...roll.dice], rerolls: [...roll.rerolls],
    })),
    cardDraws: tabletopOverrideQueue.cardDraws.map((draw) => ({ ...draw })),
    rngDiceQueue: [...rngDiceQueue],
    rngPickQueue: [...rngPickQueue],
  };
}

export function restoreTabletopOverrideQueue(snapshot: TabletopOverrideQueueSnapshot): void {
  tabletopOverrideQueue.actionRolls.splice(0, tabletopOverrideQueue.actionRolls.length, ...snapshot.actionRolls);
  tabletopOverrideQueue.huntTiles.splice(0, tabletopOverrideQueue.huntTiles.length, ...snapshot.huntTiles);
  tabletopOverrideQueue.huntRolls.splice(0, tabletopOverrideQueue.huntRolls.length, ...snapshot.huntRolls);
  tabletopOverrideQueue.combatRolls.splice(0, tabletopOverrideQueue.combatRolls.length, ...snapshot.combatRolls);
  tabletopOverrideQueue.cardDraws.splice(0, tabletopOverrideQueue.cardDraws.length, ...snapshot.cardDraws);
  rngDiceQueue.splice(0, rngDiceQueue.length, ...snapshot.rngDiceQueue);
  rngPickQueue.splice(0, rngPickQueue.length, ...snapshot.rngPickQueue);
}

/** Card ids are retained only as opaque slot identifiers; callers should display slot numbers, not card faces. */
export const aiHandSlots: string[] = [];
const recoverDrawsByTurn = new Map<number, RecoverDraws>();
const pendingDrawSwaps = new Map<string, PendingDrawSwap>();
const staleDrawPromptIds = new Set<string>();
const staleRecoverDrawSlotsByTurn = new Map<number, Set<string>>();
const scannedCardIds = new Set<string>();

export function resetTabletopCardTracking(): void {
  recoverDrawsByTurn.clear();
  pendingDrawSwaps.clear();
  staleDrawPromptIds.clear();
  staleRecoverDrawSlotsByTurn.clear();
  scannedCardIds.clear();
  tabletopOverrideQueue.cardDraws.length = 0;
  aiHandSlots.length = 0;
}

function recoverDrawPromptId(turn: number, side: Side, deck: Deck, aiSide: Side): string {
  return `recover-draw-${turn}-${side === aiSide ? 'ai' : 'fp'}-${deck}`;
}

export function getAiHandSlotCount(): number {
  return aiHandSlots.length;
}

export function consumeAiHandSlot(cardId: string): { slotIndex: number } | null {
  const slotIndex = aiHandSlots.indexOf(cardId);
  if (slotIndex < 0) return null;
  aiHandSlots.splice(slotIndex, 1);
  return { slotIndex };
}

export function enqueueAiPlayedSlot(
  side: Side,
  cardId: string,
  handBefore?: readonly string[],
  verb: 'played' | 'discarded' = 'played',
): boolean {
  if (!tabletopOverrideQueue.enabled) return false;
  const card = EVENT_BY_ID[cardId];
  if (!card) return false;
  let slotIndex = aiHandSlots.indexOf(cardId);
  if (slotIndex < 0 && handBefore) {
    slotIndex = handBefore.indexOf(cardId);
  }
  if (slotIndex < 0) {
    slotIndex = 0;
  }
  const deck = card.deck === 'Character' ? 'character' : 'strategy';
  enqueuePrompt(buildAiPlayedSlotPrompt(
    side,
    slotIndex,
    cardId,
    card.name,
    deck,
    verb,
  ));
  return true;
}

export function reconcileDeckMismatch(
  playedId: string,
  playedName: string,
  deck: Deck,
  actualPhysicalId: string,
  actualPhysicalName: string,
): string {
  void playedId;
  void actualPhysicalId;
  return `Mismatch kept intact for AI strategy: remove '${playedName}' from your physical ${deck} draw deck (place in play/discard), and shuffle '${actualPhysicalName}' back into that physical deck.`;
}

const isD6 = (values: readonly number[]): boolean =>
  values.every((value) => Number.isInteger(value) && value >= 1 && value <= 6);

const isDieFace = (value: string): value is DieFace =>
  ['character', 'army', 'muster', 'event', 'armyMuster', 'will', 'eye'].includes(value);

const validForSide = (side: Side, faces: readonly DieFace[]): boolean =>
  faces.every((face) => isDieFace(face) && !(side === 'fp' && face === 'eye') && !(side === 'shadow' && face === 'will'));

export function setTabletopOverridesEnabled(enabled: boolean): void {
  tabletopOverrideQueue.enabled = enabled;
}

export function queueActionRoll(side: Side, dice: readonly DieFace[]): void {
  if (!validForSide(side, dice)) throw new Error('Invalid tabletop action-die faces for side');
  tabletopOverrideQueue.actionRolls.push({ side, count: dice.length, dice: [...dice] });
}

export function takeActionRoll(side: Side, count: number): DieFace[] | null {
  const next = tabletopOverrideQueue.actionRolls[0];
  if (!tabletopOverrideQueue.enabled || !next || next.side !== side || next.count !== count || !validForSide(side, next.dice)) return null;
  tabletopOverrideQueue.actionRolls.shift();
  return [...next.dice];
}

export function queueHuntTile(tile: TileRef): void {
  if (('std' in tile && (!Number.isInteger(tile.std) || tile.std < 0))
    || ('spec' in tile && (typeof tile.spec !== 'string' || tile.spec.length === 0))) {
    throw new Error('Invalid tabletop Hunt tile reference');
  }
  tabletopOverrideQueue.huntTiles.push({ ...tile });
}

export function peekHuntTile(): TileRef | null {
  if (!tabletopOverrideQueue.enabled) return null;
  const next = tabletopOverrideQueue.huntTiles[0];
  return next ? { ...next } : null;
}

export function takeHuntTile(): TileRef | null {
  if (!tabletopOverrideQueue.enabled || tabletopOverrideQueue.huntTiles.length === 0) return null;
  return tabletopOverrideQueue.huntTiles.shift() ?? null;
}

export function queueHuntRoll(level: number, rerolls: number, dice: readonly number[], rerollDice: readonly number[]): void {
  if (!Number.isInteger(level) || level < 0 || !Number.isInteger(rerolls) || rerolls < 0
    || dice.length !== level || rerollDice.length > rerolls || !isD6(dice) || !isD6(rerollDice)) {
    throw new Error('Invalid tabletop Hunt roll');
  }
  tabletopOverrideQueue.huntRolls.push({ level, rerolls, dice: [...dice], rerollDice: [...rerollDice] });
}

export function takeHuntRoll(level: number, rerolls: number): { dice: number[]; rerollDice: number[] } | null {
  const next = tabletopOverrideQueue.huntRolls[0];
  if (!tabletopOverrideQueue.enabled || !next || next.level !== level || next.rerolls !== rerolls
    || next.dice.length !== level || next.rerollDice.length > rerolls || !isD6(next.dice) || !isD6(next.rerollDice)) return null;
  tabletopOverrideQueue.huntRolls.shift();
  return { dice: [...next.dice], rerollDice: [...next.rerollDice] };
}

export function queueCombatRoll(
  side: Side,
  count: number,
  dice: readonly number[],
  rerolls: readonly number[],
  promptId?: string,
): void {
  if (!Number.isInteger(count) || count < 0 || dice.length !== count || rerolls.length > count
    || !isD6(dice) || !isD6(rerolls)) {
    throw new Error('Invalid tabletop Combat roll');
  }
  tabletopOverrideQueue.combatRolls.push({ side, count, dice: [...dice], rerolls: [...rerolls], promptId });
  if (promptId && physicalCombatRollQueuedHandler) {
    try {
      physicalCombatRollQueuedHandler(promptId);
    } catch (error) {
      const index = tabletopOverrideQueue.combatRolls.findIndex((roll) => roll.promptId === promptId);
      if (index >= 0) tabletopOverrideQueue.combatRolls.splice(index, 1);
      throw error;
    }
  }
}

export function takeCombatRoll(side: Side, count: number): { dice: number[]; rerolls: number[] } | null {
  const index = tabletopOverrideQueue.combatRolls.findIndex((roll) => roll.side === side && roll.count === count);
  if (!tabletopOverrideQueue.enabled || index < 0
    || tabletopOverrideQueue.combatRolls[index]!.dice.length !== count
    || tabletopOverrideQueue.combatRolls[index]!.rerolls.length > count
    || !isD6(tabletopOverrideQueue.combatRolls[index]!.dice)
    || !isD6(tabletopOverrideQueue.combatRolls[index]!.rerolls)) return null;
  const next = tabletopOverrideQueue.combatRolls.splice(index, 1)[0]!;
  return { dice: [...next.dice], rerolls: [...next.rerolls] };
}

export function queueCardDraw(side: Side, deck: Deck, cardId: string, promptId?: string): void {
  if (!cardId) throw new Error('Invalid tabletop Event card id');
  tabletopOverrideQueue.cardDraws.push({ side, deck, cardId, promptId });
}

export function recordPendingDrawSwap(promptId: string, side: Side, deck: Deck, placeholderId: string): void {
  if (!promptId || !placeholderId) throw new Error('Invalid tabletop draw swap');
  pendingDrawSwaps.set(promptId, { side, deck, placeholderId });
}

export function applyPendingDrawSwap(
  state: GameState,
  promptId: string,
  aiSide: Side,
): OpeningHandResyncResult {
  if (staleDrawPromptIds.delete(promptId)) return { synced: 0, missing: 0 };
  const pending = pendingDrawSwaps.get(promptId);
  const scanned = tabletopOverrideQueue.cardDraws.find((entry) => entry.promptId === promptId);
  if (!pending || !scanned || scanned.side !== pending.side || scanned.deck !== pending.deck
    || !cardMatches(scanned.cardId, pending.side, pending.deck)) {
    return { synced: 0, missing: 1 };
  }

  const hand = state.cards[pending.side].hand;
  const drawPile = state.cards[pending.side].draw[pending.deck];
  const placeholderIndex = hand.indexOf(pending.placeholderId);
  if (placeholderIndex < 0
    || (hand.includes(scanned.cardId) && scanned.cardId !== pending.placeholderId)
    || (scanned.cardId !== pending.placeholderId && !drawPile.includes(scanned.cardId))) {
    return { synced: 0, missing: 1 };
  }

  hand.splice(placeholderIndex, 1);
  drawPile.unshift(pending.placeholderId);
  const replacementIndex = drawPile.indexOf(scanned.cardId);
  if (replacementIndex < 0) {
    hand.push(pending.placeholderId);
    drawPile.shift();
    return { synced: 0, missing: 1 };
  }
  hand.push(drawPile.splice(replacementIndex, 1)[0]!);
  tabletopOverrideQueue.cardDraws.splice(
    tabletopOverrideQueue.cardDraws.indexOf(scanned),
    1,
  );
  pendingDrawSwaps.delete(promptId);
  if (pending.side === aiSide && !aiHandSlots.includes(scanned.cardId)) aiHandSlots.push(scanned.cardId);
  return { synced: 1, missing: 0 };
}

export function cancelPendingDrawSwaps(): void {
  tabletopOverrideQueue.cardDraws.splice(0, tabletopOverrideQueue.cardDraws.length);
  recoverDrawsByTurn.clear();
  pendingDrawSwaps.clear();
  staleDrawPromptIds.clear();
  staleRecoverDrawSlotsByTurn.clear();
}

export function rememberRecoverDraws(state: GameState, turn: number): void {
  const draws: RecoverDraws = {};
  for (const side of ['fp', 'shadow'] as Side[]) {
    const sideDraws: Partial<Record<Deck, string>> = {};
    for (const cardId of state.cards[side].hand.slice(-2)) {
      const deck = deckForCard(cardId);
      if (deck) sideDraws[deck] = cardId;
    }
    draws[side] = sideDraws;
  }
  recoverDrawsByTurn.set(turn, draws);
}

export function pruneStaleDrawSwaps(state: GameState, aiSide: Side | null): void {
  for (const [promptId, pending] of pendingDrawSwaps) {
    if (state.cards[pending.side].hand.includes(pending.placeholderId)) continue;
    pendingDrawSwaps.delete(promptId);
    staleDrawPromptIds.add(promptId);
  }

  for (const [turn, draws] of recoverDrawsByTurn) {
    for (const side of ['fp', 'shadow'] as Side[]) {
      for (const deck of ['character', 'strategy'] as Deck[]) {
        const drawnId = draws[side]?.[deck];
        if (drawnId && state.cards[side].hand.includes(drawnId)) continue;
        const sideDraws = draws[side];
        if (sideDraws) delete sideDraws[deck];
        const key = `${side}:${deck}`;
        const staleSlots = staleRecoverDrawSlotsByTurn.get(turn) ?? new Set<string>();
        staleSlots.add(key);
        staleRecoverDrawSlotsByTurn.set(turn, staleSlots);
        if (aiSide) staleDrawPromptIds.add(recoverDrawPromptId(turn, side, deck, aiSide));
      }
    }
  }

  const kept: CardDrawOverride[] = [];
  for (const entry of tabletopOverrideQueue.cardDraws) {
    const pending = entry.promptId ? pendingDrawSwaps.get(entry.promptId) : undefined;
    const recoverStale = entry.promptId ? staleDrawPromptIds.has(entry.promptId) : false;
    const cardStillAvailable = state.cards[entry.side].hand.includes(entry.cardId)
      || state.cards[entry.side].draw[entry.deck].includes(entry.cardId);
    if (recoverStale || !cardStillAvailable) {
      if (pending && entry.promptId) {
        pendingDrawSwaps.delete(entry.promptId);
        staleDrawPromptIds.add(entry.promptId);
      }
      continue;
    }
    kept.push(entry);
  }
  tabletopOverrideQueue.cardDraws.splice(0, tabletopOverrideQueue.cardDraws.length, ...kept);
  if (aiSide) {
    const aiHand = new Set(state.cards[aiSide].hand);
    const pendingAiCards = new Set(getPendingAiPlayedCardIds());
    aiHandSlots.splice(0, aiHandSlots.length,
      ...aiHandSlots.filter((cardId) => aiHand.has(cardId) || pendingAiCards.has(cardId)));
  }
}

export function resyncRecoverDraws(state: GameState, aiSide: Side, turn: number): OpeningHandResyncResult {
  const draws = recoverDrawsByTurn.get(turn);
  recoverDrawsByTurn.delete(turn);
  const promptPrefix = `recover-draw-${turn}-`;
  if (!tabletopOverrideQueue.enabled || !draws) return { synced: 0, missing: 4 };

  const completed = new Set<CardDrawOverride>();
  const staleSlots = staleRecoverDrawSlotsByTurn.get(turn) ?? new Set<string>();
  const scanned = tabletopOverrideQueue.cardDraws.filter((entry) => entry.promptId?.startsWith(promptPrefix));
  for (const entry of scanned) {
    const { side, deck, cardId } = entry;
    if (staleSlots.has(`${side}:${deck}`)) {
      continue;
    }
    const expectedSide: Side = entry.promptId?.includes('-ai-') ? aiSide : 'fp';
    const drawnId = draws[side]?.[deck];
    if (side !== expectedSide || !drawnId || !cardMatches(cardId, side, deck)) continue;

    const hand = state.cards[side].hand;
    const drawPile = state.cards[side].draw[deck];
    const drawnIndex = hand.indexOf(drawnId);
    if (drawnIndex < 0 || (hand.includes(cardId) && cardId !== drawnId)
      || (cardId !== drawnId && !drawPile.includes(cardId))) continue;

    hand.splice(drawnIndex, 1);
    drawPile.unshift(drawnId);
    const replacementIndex = drawPile.indexOf(cardId);
    if (replacementIndex < 0) {
      hand.push(drawnId);
      drawPile.shift();
      continue;
    }
    hand.push(drawPile.splice(replacementIndex, 1)[0]!);
    completed.add(entry);
  }

  tabletopOverrideQueue.cardDraws.splice(
    0,
    tabletopOverrideQueue.cardDraws.length,
    ...tabletopOverrideQueue.cardDraws.filter((entry) =>
      !completed.has(entry) && !entry.promptId?.startsWith(promptPrefix)),
  );
  for (const promptId of staleDrawPromptIds) {
    if (promptId.startsWith(promptPrefix)) staleDrawPromptIds.delete(promptId);
  }
  staleRecoverDrawSlotsByTurn.delete(turn);
  return {
    synced: completed.size,
    missing: Math.max(0, 4 - completed.size - staleSlots.size),
  };
}

export function resyncOpeningHand(state: GameState, aiSide: Side): OpeningHandResyncResult {
  const slots = (['fp', 'shadow'] as Side[]).flatMap((side) =>
    (['character', 'strategy'] as Deck[]).map((deck) => ({ side, deck })));
  if (!tabletopOverrideQueue.enabled) return { synced: 0, missing: slots.length };

  const slotKey = (side: Side, deck: Deck): string => `${side}:${deck}`;
  const candidates = tabletopOverrideQueue.cardDraws.filter(({ side, deck, cardId }) =>
    cardMatches(cardId, side, deck)
      && (state.cards[side].draw[deck].includes(cardId) || state.cards[side].hand.includes(cardId)));
  const candidateSlots = new Set(candidates.map(({ side, deck }) => slotKey(side, deck)));
  for (const { side, deck } of slots) {
    if (!candidateSlots.has(slotKey(side, deck))) continue;
    const piles = state.cards[side];
    for (let i = piles.hand.length - 1; i >= 0; i--) {
      const cardId = piles.hand[i]!;
      if (cardMatches(cardId, side, deck)) piles.draw[deck].unshift(piles.hand.splice(i, 1)[0]!);
    }
  }

  const consumed = new Set<CardDrawOverride>();
  const syncedSlots = new Set<string>();
  const scannedAiCards: string[] = [];
  for (const entry of tabletopOverrideQueue.cardDraws) {
    const { side, deck, cardId } = entry;
    if (!candidateSlots.has(slotKey(side, deck)) || !cardMatches(cardId, side, deck)) continue;
    const drawPile = state.cards[side].draw[deck];
    const index = drawPile.indexOf(cardId);
    if (index < 0) continue;
    state.cards[side].hand.push(drawPile.splice(index, 1)[0]!);
    consumed.add(entry);
    syncedSlots.add(slotKey(side, deck));
    if (side === aiSide) scannedAiCards.push(cardId);
  }
  tabletopOverrideQueue.cardDraws.splice(
    0,
    tabletopOverrideQueue.cardDraws.length,
    ...tabletopOverrideQueue.cardDraws.filter((entry) => !consumed.has(entry)),
  );
  aiHandSlots.splice(0, aiHandSlots.length, ...scannedAiCards);
  return { synced: consumed.size, missing: slots.filter(({ side, deck }) => !syncedSlots.has(slotKey(side, deck))).length };
}

export function peekCardDraw(side: Side, deck: Deck): string | null {
  if (!tabletopOverrideQueue.enabled) return null;
  const next = tabletopOverrideQueue.cardDraws[0];
  return next && next.side === side && next.deck === deck ? next.cardId : null;
}

export function takeCardDraw(side: Side, deck: Deck): string | null {
  if (!tabletopOverrideQueue.enabled) return null;
  const next = tabletopOverrideQueue.cardDraws[0];
  if (!next || next.side !== side || next.deck !== deck) return null;
  tabletopOverrideQueue.cardDraws.shift();
  return next.cardId;
}

function sideForCard(cardId: string): Side | null {
  const card = EVENT_BY_ID[cardId];
  if (!card) return null;
  return card.side === 'Shadow' ? 'shadow' : 'fp';
}

function deckForCard(cardId: string): Deck | null {
  const card = EVENT_BY_ID[cardId];
  if (!card) return null;
  return card.deck === 'Character' ? 'character' : 'strategy';
}

function cardMatches(cardId: string, side: Side, deck: Deck): boolean {
  const card = EVENT_BY_ID[cardId];
  return !!card && (card.side === 'Shadow') === (side === 'shadow')
    && (card.deck === 'Character' ? 'character' : 'strategy') === deck;
}

function otherSide(side: Side): Side {
  return side === 'fp' ? 'shadow' : 'fp';
}

export function ingestScannedEvents(events: readonly TabletopScanEvent[], aiSide: Side | null): ScanIngestResult {
  let accepted = 0;
  let warning: string | null = null;
  for (const event of events) {
    if (event.engine_kind !== 'event') continue;
    const prompt = getActivePrompt();
    const isFixPrompt = prompt?.kind === 'scan_card' && Boolean(prompt.mismatch);

    if (!isFixPrompt && scannedCardIds.has(event.engine_id)) {
      warning = 'Duplicate card: already scanned in this game. Use "Wrong Card — Fix" or Reset Cam if fixing a misread.';
      continue;
    }
    scannedCardIds.add(event.engine_id);
    if (prompt?.kind === 'scan_card') {
      if (staleDrawPromptIds.has(prompt.id)) {
        accepted++;
        warning = null;
        advancePrompt();
        continue;
      }
      if (prompt.mismatch) {
        // Free up the wrongly assigned card ID so it can be scanned again later if needed
        scannedCardIds.delete(prompt.mismatch.playedId);
        const actualPhysicalName = EVENT_BY_ID[event.engine_id]?.name ?? event.engine_id;
        warning = reconcileDeckMismatch(
          prompt.mismatch.playedId,
          prompt.mismatch.playedName,
          prompt.mismatch.deck,
          event.engine_id,
          actualPhysicalName,
        );
        advancePrompt();
        continue;
      }
      const cardSide = sideForCard(event.engine_id);
      const cardDeck = deckForCard(event.engine_id);
      if (cardSide !== prompt.side || cardDeck !== prompt.deck) {
        warning = 'Wrong card type for this step.';
        continue;
      }
      if (aiHandSlots.includes(event.engine_id)) {
        warning = 'This card was already scanned for the AI hand.';
        continue;
      }
      queueCardDraw(prompt.side, prompt.deck, event.engine_id, prompt.id);
      if (prompt.side === aiSide && !pendingDrawSwaps.has(prompt.id)) aiHandSlots.push(event.engine_id);
      accepted++;
      warning = null;
      advancePrompt();
      continue;
    }

    if (!aiSide) continue;
    const side = event.mode === 'ai_draw' ? aiSide : otherSide(aiSide);
    if (sideForCard(event.engine_id) !== side) continue;
    const deck = deckForCard(event.engine_id);
    if (!deck) continue;
    if (event.mode === 'ai_draw' && aiHandSlots.includes(event.engine_id)) {
      warning = 'This card was already scanned for the AI hand.';
      continue;
    }
    queueCardDraw(side, deck, event.engine_id);
    if (event.mode === 'ai_draw') aiHandSlots.push(event.engine_id);
    accepted++;
    warning = null;
  }
  return { accepted, warning };
}

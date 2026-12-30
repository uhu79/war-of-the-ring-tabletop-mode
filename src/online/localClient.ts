// Local in-browser game client (no network). Runs the engine directly via the same
// wotrAdapter the server uses. Two modes:
//   • hotseat  — two humans share the screen; whoever is up controls it.
//   • vs AI    — the human plays one side; the heuristic AI (src/ai) auto-plays the
//                other. The human only ever sees their own redacted view and only
//                acts on their own turn; the AI's moves are applied between turns.
import { Rng, recordPlay, recordFinish, type PlayMode } from 'digital-boardgame-framework';
import { submitReportViaHttp } from 'digital-boardgame-framework/client';
import { createGame } from '../engine/setup';
import { wotrAdapter, startGame } from '../adapter/wotrAdapter';
import { chooseAction } from '../ai/wotrAI';
import { log } from '../engine/log';
import type { DieFace, GameState, Side } from '../engine/types';
import type { WotrAction } from '../adapter/wotrAction';
import type { GameClientApi, ViewResult } from './gameClient';
import { applyCombatScenario } from '../devtabs/combatScenario';
import { applyMordorScenario } from '../devtabs/mordorScenario';
import { saveLocalGame, clearLocalGame, type LocalSave } from './localSave';
import { EVENT_BY_ID } from '../engine/data';
import { setTabletopBridgeGameId } from '../tabletop/bridgeClient';
import {
  applyPendingDrawSwap,
  beginRngCapture,
  drainConsumedPreQueuedDraws,
  endRngCapture,
  enqueueAiPlayedSlot,
  flushCompletedDrawSwaps,
  installTabletopRngInterceptor,
  setPendingDrawsCanceledHandler,
  setPhysicalActionRollApplier,
  setPhysicalCombatRollQueuedHandler,
  getPhysicalDiceConfig,
  snapshotTabletopOverrideQueue,
  restoreTabletopOverrideQueue,
  recordPendingDrawSwap,
  rememberRecoverDraws,
  resyncOpeningHand as resyncOpeningHandState,
  resyncRecoverDraws,
  pruneStaleDrawSwaps,
  resetTabletopCardTracking,
  syncAiHandSlots,
  tabletopOverrideQueue,
} from '../tabletop/overrides';
import {
  buildMidTurnDrawPrompt,
  buildPickRandomPrompt,
  buildRecoverDrawPrompts,
  buildRollActionDicePrompt,
  buildRollCombatDicePrompt,
  buildRollGenericDicePrompt,
  clearPrompts,
  enqueuePrompt,
  getActivePrompt,
  hasSeenPromptId,
  setPromptClearHandler,
  subscribePrompts,
} from '../tabletop/prompts';

const other = (s: Side): Side => (s === 'fp' ? 'shadow' : 'fp');
const sideName = (s: Side): string => (s === 'fp' ? 'Free Peoples' : 'Shadow');
// Same-origin on the deployed site; the deployed (CORS-open) endpoint from the local
// dev client, which has no Functions runtime.
const isLocalDev = typeof window !== 'undefined' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(window.location.hostname);
const REPORT_ENDPOINT = (isLocalDev ? 'https://war-of-the-ring.pages.dev' : '') + '/api/report';
const clone = (s: GameState): GameState => JSON.parse(JSON.stringify(s));

// "Randomness fingerprint" of a state: the RNG cursor (advances on any dice/Hunt/
// combat roll via withRng) plus the total cards left in the draw piles (a card draw
// shrinks a pile without touching the RNG). If an action changes either, it rolled
// dice or drew a card — i.e. it revealed hidden information. Undoing across that is a
// "foreknowledge" undo.
const drawTotal = (s: GameState): number =>
  (['fp', 'shadow'] as Side[]).reduce((n, side) => n + s.cards[side].draw.character.length + s.cards[side].draw.strategy.length, 0);
const fingerprint = (s: GameState): string => `${s.rngState}|${drawTotal(s)}`;

let unsubscribeActivePrompts: (() => void) | null = null;

export function makeLocalClient(seed: number, opts: { scenario?: 'combat' | 'mordor'; aiSide?: Side; resume?: LocalSave } = {}): GameClientApi {
  installTabletopRngInterceptor();
  setPhysicalCombatRollQueuedHandler(null);
  setPendingDrawsCanceledHandler(null);
  setPromptClearHandler(null);
  unsubscribeActivePrompts?.();
  unsubscribeActivePrompts = null;
  clearPrompts();
  const resume = opts.resume ?? null;
  if (!resume) resetTabletopCardTracking();
  let state: GameState = resume ? resume.state : startGame(createGame({ seed }));
  const stateListeners = new Set<() => void>();
  const notifyStateListeners = (): void => {
    for (const listener of stateListeners) listener();
  };
  if (!resume && opts.scenario === 'combat') state = applyCombatScenario(state);
  if (!resume && opts.scenario === 'mordor') state = applyMordorScenario(state);
  const aiSide = resume ? resume.aiSide : (opts.aiSide ?? null);  // the side the AI plays (null = hotseat)
  if (resume && aiSide) syncAiHandSlots(state, aiSide, true);
  const human: Side = aiSide ? other(aiSide) : 'fp';
  // Dev scenarios are throwaway boards; a resumed game is not a NEW play, so neither
  // is beaconed or persisted.
  const persist = !opts.scenario;
  // Play-counter beacons only from a real page: the probe scripts drive this client
  // headlessly under vite-node, where they would otherwise ping the live hub and
  // inflate the counts. (probe-local-save stubs `window` and `fetch` to test them.)
  const beacons = persist && typeof window !== 'undefined';
  // Best-effort play-count beacon, once when a local game starts (never throws/blocks).
  // The mode is fixed for the life of this client (aiSide never changes), so the finish
  // beacon below reuses it verbatim.
  const playMode: PlayMode = aiSide ? 'ai' : 'hotseat';
  if (beacons && !resume) recordPlay('war-of-the-ring', playMode);
  // Matching "game finished" beacon: fires once, on the transition into game-over only.
  // Seeded from the starting state, so reopening an already-finished game never fires.
  // Undo can step back out of game-over, but this client still counts one finish.
  // Outcome only for vs-AI, from the human's side; hotseat has no single "human" side.
  let finishRecorded = !!wotrAdapter.result?.(state);
  const maybeRecordFinish = (): void => {
    if (!beacons || finishRecorded || !wotrAdapter.result?.(state)) return;
    finishRecorded = true;
    recordFinish('war-of-the-ring', playMode,
      aiSide ? { outcome: state.winner === human ? 'win' : 'loss' } : {});
  };
  // Restoring the AI's tie-break cursor (rather than re-seeding) keeps a resumed game
  // on the same deterministic track it was already following.
  const aiRng = resume ? Rng.fromState(resume.aiRng) : new Rng(seed * 1000 + 7);
  // The name this game's whole log is kept under in the browser (src/play/fullLog.ts);
  // carried in the save so a resumed game finds it again.
  const logKey = resume?.logKey ?? `local:${seed}:${Date.now().toString(36)}`;
  setTabletopBridgeGameId(logKey);

  // Move-receipt times (feature F): the local mirror of the server's
  // dbf_log_times. The CLIENT stamps its own clock whenever the log grows —
  // the engine stays clock-free. Ascending by seq; a log entry's display time
  // is the first stamp with seq >= entry.seq.
  const logTimes: { seq: number; at: number }[] = resume?.logTimes ? [...resume.logTimes] : [];
  const stampNow = (): void => {
    const last = state.log[state.log.length - 1];
    if (!last) return;
    // An undo shrank the log: stamps past its end are for entries that no
    // longer exist — drop them so the replayed moves get fresh times.
    while (logTimes.length && logTimes[logTimes.length - 1]!.seq > last.seq) logTimes.pop();
    const prev = logTimes[logTimes.length - 1];
    if (!prev || last.seq > prev.seq) logTimes.push({ seq: last.seq, at: Date.now() });
  };

  /** Write the game to its slot after anything that changes it. Once the game is over
   *  the slot is dropped instead — there is nothing left to resume, and leaving it
   *  would offer the player a finished game from the lobby. */
  const persistNow = (): void => {
    if (!persist) return;
    maybeRecordFinish();
    if (wotrAdapter.result?.(state)) { clearLocalGame(); return; }
    saveLocalGame({
      schemaVersion: wotrAdapter.schemaVersion ?? 0, state, aiSide,
      aiRng: aiRng.serialize(), oppLogStart: entriesThrough(oppLogSeq), oppLogSeq, turn: state.turn, logTimes, logKey,
    });
  };
  const resyncOpeningHandForClient = aiSide
    ? (turn?: number, promptId?: string) => {
      const result = promptId
        ? applyPendingDrawSwap(state, promptId, aiSide)
        : turn === undefined
          ? resyncOpeningHandState(state, aiSide)
          : resyncRecoverDraws(state, aiSide, turn);
      persistNow();
      notifyStateListeners();
      return result;
    }
    : undefined;

  // The AI waits while the human has a result of their own action still to see — a card's
  // roll, a Hunt tile, a battle's outcome. It used to reply inside the same submit, so the
  // human's popup only appeared after the AI's move and its questions (player report
  // 184z1h4c0v086i62: the Athelas roll popped up after the Shadow's Stormcrow prompt).
  // Released by resumeAI(), which the page calls once those popups are clicked through —
  // never by a poll, so a slow reader isn't overtaken.
  let aiHeld = false;
  const resultMarks = (s: GameState): string =>
    `${(s.notices ?? []).reduce((m, n) => Math.max(m, n.seq), 0)}/${(s.hunt.draws ?? []).reduce((m, d) => Math.max(m, d.seq), 0)}/${s.lastBattle?.seq ?? 0}`;

  let midDrawPromptSequence = 0;
  const pendingActionRolls = new Map<string, {
    side: Side;
    turn: number;
    logSeq: number;
    count: number;
    huntBoxBase: number;
  }>();
  const queuedRollPromptIds = new Set<string>();
  let pendingCombatReplay: {
    beforeState: GameState;
    action: WotrAction;
    actor: Side;
    promptIds: Set<string>;
    aiHadCard: boolean;
    marksBefore: string;
  } | null = null;
  const enqueuePhysicalRollPrompts = (entries: readonly GameState['log'][number][]): void => {
    if (!tabletopOverrideQueue.enabled) return;
    const diceConfig = getPhysicalDiceConfig();
    const enqueueActionPrompt = (
      entry: GameState['log'][number],
      side: Side,
      count: number,
      huntBoxBase = 0,
    ): void => {
      const id = `action-roll-${entry.seq}-${side}`;
      const shouldPrompt = aiSide && side === aiSide ? diceConfig.actionDice.ai : diceConfig.actionDice.human;
      if (count <= 0 || !shouldPrompt || queuedRollPromptIds.has(id) || hasSeenPromptId(id)) return;
      queuedRollPromptIds.add(id);
      pendingActionRolls.set(id, { side, turn: entry.turn, logSeq: entry.seq, count, huntBoxBase });
      enqueuePrompt(buildRollActionDicePrompt(side, count, id));
    };

    for (const entry of entries) {
      const payload = entry.payload;
      if (!payload || typeof payload !== 'object') continue;
      const data = payload as Record<string, unknown>;
      if (entry.kind === 'roll') {
        const fpDice = data.fp;
        if (Array.isArray(fpDice)) enqueueActionPrompt(entry, 'fp', fpDice.length);

        const shadowDice = data.shadow;
        const eyes = typeof data.eyes === 'number' ? data.eyes : 0;
        const shadowCount = Array.isArray(shadowDice) ? shadowDice.length + eyes : 0;
        if (shadowCount > 0) {
          const huntBoxAfterRoll = typeof data.huntBox === 'number' ? data.huntBox : state.hunt.box;
          enqueueActionPrompt(entry, 'shadow', shadowCount, huntBoxAfterRoll - eyes);
        }
      }
    }
  };

  const missingPhysicalCombatRolls = (
    beforeState: GameState,
    afterState: GameState,
  ): Array<{ id: string; side: Side; count: number }> => {
    if (!tabletopOverrideQueue.enabled) return [];
    const config = getPhysicalDiceConfig().combatDice;
    const shouldPrompt = (side: Side): boolean =>
      aiSide && side === aiSide ? config.ai : config.human;
    const queued = [...tabletopOverrideQueue.combatRolls];
    const missing: Array<{ id: string; side: Side; count: number }> = [];
    const previousSeq = beforeState.log[beforeState.log.length - 1]?.seq ?? 0;
    for (const entry of afterState.log) {
      if (entry.seq <= previousSeq || entry.kind !== 'combat' || !entry.payload || typeof entry.payload !== 'object') continue;
      const data = entry.payload as Record<string, unknown>;
      if (data.attackerSide !== 'fp' && data.attackerSide !== 'shadow') continue;
      const attackerSide = data.attackerSide;
      const defenderSide: Side = attackerSide === 'fp' ? 'shadow' : 'fp';
      const attacker = data.attacker;
      const defender = data.defender;
      if (!attacker || typeof attacker !== 'object' || !defender || typeof defender !== 'object') continue;
      const rolls: Array<{ side: Side; count: number }> = [
        { side: attackerSide, count: Array.isArray((attacker as Record<string, unknown>).dice)
          ? ((attacker as Record<string, unknown>).dice as unknown[]).length : 0 },
        { side: defenderSide, count: Array.isArray((defender as Record<string, unknown>).dice)
          ? ((defender as Record<string, unknown>).dice as unknown[]).length : 0 },
      ];
      for (const roll of rolls) {
        if (roll.count <= 0 || !shouldPrompt(roll.side)) continue;
        const id = `combat-roll-${entry.seq}-${roll.side}-${roll.count}`;
        const queuedIndex = queued.findIndex((item) => item.side === roll.side && item.count === roll.count);
        if (queuedIndex >= 0) {
          queued.splice(queuedIndex, 1);
          queuedRollPromptIds.add(id);
          continue;
        }
        if (queuedRollPromptIds.has(id) || hasSeenPromptId(id)) {
          queuedRollPromptIds.add(id);
          continue;
        }
        missing.push({ id, side: roll.side, count: roll.count });
      }
    }
    return missing;
  };

  const commitAppliedAction = (beforeState: GameState, afterState: GameState, action: WotrAction): void => {
    const previousTurn = beforeState.turn;
    const previousLogSeq = beforeState.log[beforeState.log.length - 1]?.seq ?? 0;
    const preScannedDraws = drainConsumedPreQueuedDraws();
    const handsBefore = {
      fp: new Set(beforeState.cards.fp.hand),
      shadow: new Set(beforeState.cards.shadow.hand),
    };
    state = afterState;

    if (aiSide && tabletopOverrideQueue.enabled) {
      for (const cardId of beforeState.cards[aiSide].hand) {
        if (!state.cards[aiSide].hand.includes(cardId)) {
          enqueueAiPlayedSlot(
            aiSide,
            cardId,
            beforeState.cards[aiSide].hand,
            action.kind === 'discardCard' ? 'discarded' : 'played',
          );
        }
      }
    }

    if (!tabletopOverrideQueue.enabled) {
      pruneStaleDrawSwaps(state, aiSide);
      return;
    }
    enqueuePhysicalRollPrompts(state.log.filter((entry) => entry.seq > previousLogSeq));
    if (!aiSide) {
      pruneStaleDrawSwaps(state, aiSide);
      return;
    }
    const turnAdvanced = state.turn > previousTurn;
    const recoverDrawIds = new Set<string>();
    if (turnAdvanced) {
      for (const side of ['fp', 'shadow'] as Side[]) {
        for (const cardId of state.cards[side].hand.slice(-2)) {
          if (!handsBefore[side].has(cardId)) recoverDrawIds.add(cardId);
        }
      }
    }

    for (const side of ['fp', 'shadow'] as Side[]) {
      for (const cardId of state.cards[side].hand) {
        if (handsBefore[side].has(cardId) || recoverDrawIds.has(cardId) || preScannedDraws.has(cardId)) continue;
        const card = EVENT_BY_ID[cardId];
        if (!card || (card.side === 'Shadow') !== (side === 'shadow')) continue;
        const deck = card.deck === 'Character' ? 'character' : 'strategy';
        const promptId = `mid-turn-draw-${state.turn}-${++midDrawPromptSequence}`;
        recordPendingDrawSwap(promptId, side, deck, cardId);
        enqueuePrompt(buildMidTurnDrawPrompt(side, deck, promptId, side === aiSide));
      }
    }
    if (turnAdvanced) {
      const drawnSlots = rememberRecoverDraws(state, state.turn, beforeState, preScannedDraws);
      for (const prompt of buildRecoverDrawPrompts(aiSide, state.turn, drawnSlots)) enqueuePrompt(prompt);
    }
    pruneStaleDrawSwaps(state, aiSide);
  };

  const applyLocalAction = (action: WotrAction, actor: Side): boolean => {
    const beforeState = clone(state);
    const diceConfig = getPhysicalDiceConfig().combatDice;
    const hasPhysicalCombatDice = tabletopOverrideQueue.enabled && (diceConfig.human || diceConfig.ai);
    if (tabletopOverrideQueue.enabled) {
      const overrideSnapshot = snapshotTabletopOverrideQueue();
      const shouldCaptureRng = !aiSide || actor !== aiSide;
      if (shouldCaptureRng) beginRngCapture();
      const previewState = (() => {
        try {
          return wotrAdapter.applyAction(clone(beforeState), action, actor);
        } finally {
          restoreTabletopOverrideQueue(overrideSnapshot);
        }
      })();
      const rngRequests = shouldCaptureRng ? endRngCapture() : [];
      const missingCombat = hasPhysicalCombatDice
        ? missingPhysicalCombatRolls(beforeState, previewState)
        : [];

      if (missingCombat.length > 0 || rngRequests.length > 0) {
        pendingCombatReplay = {
          beforeState,
          action,
          actor,
          promptIds: new Set([
            ...missingCombat.map((roll) => roll.id),
            ...rngRequests.map((_, i) => `rng-${Date.now()}-${i}`),
          ]),
          aiHadCard: false,
          marksBefore: resultMarks(beforeState),
        };
        state = beforeState;
        for (const roll of missingCombat) {
          queuedRollPromptIds.add(roll.id);
          enqueuePrompt(buildRollCombatDicePrompt(roll.side, roll.count, roll.id));
        }
        rngRequests.forEach((req, i) => {
          const promptId = [...pendingCombatReplay!.promptIds][missingCombat.length + i]!;
          if (req.kind === 'dice') {
            enqueuePrompt(buildRollGenericDicePrompt(req.event, req.count, promptId));
          } else {
            enqueuePrompt(buildPickRandomPrompt(req.event, req.options, promptId));
          }
        });
        notifyStateListeners();
        return false;
      }
    }
    if (hasPhysicalCombatDice) {
      const overrideSnapshot = snapshotTabletopOverrideQueue();
      const previewState = (() => {
        try {
          return wotrAdapter.applyAction(clone(beforeState), action, actor);
        } finally {
          restoreTabletopOverrideQueue(overrideSnapshot);
        }
      })();
      const missing = missingPhysicalCombatRolls(beforeState, previewState);
      if (missing.length > 0) {
        pendingCombatReplay = {
          beforeState,
          action,
          actor,
          promptIds: new Set(missing.map((roll) => roll.id)),
          aiHadCard: false,
          marksBefore: resultMarks(beforeState),
        };
        state = beforeState;
        for (const roll of missing) {
          queuedRollPromptIds.add(roll.id);
          enqueuePrompt(buildRollCombatDicePrompt(roll.side, roll.count, roll.id));
        }
        notifyStateListeners();
        return false;
      }
    }

    const afterState = wotrAdapter.applyAction(clone(beforeState), action, actor);
    commitAppliedAction(beforeState, afterState, action);
    return true;
  };

  // Let the AI take every turn that is its own until control returns to the human
  // (or the game ends). Guarded against a stall so it can never loop forever.
  const runAI = (): void => {
    if (!aiSide || aiHeld || pendingCombatReplay) return;
    if (!tabletopOverrideQueue.enabled) {
      pendingActionRolls.clear();
    }
    let guard = 0;
    while (!wotrAdapter.result?.(state) && guard++ < 2000) {
      if (pendingCombatReplay) break;
      const actor = wotrAdapter.currentActor(state) as Side | null;
      if (actor !== aiSide) break;
      if (tabletopOverrideQueue.enabled
        && [...pendingActionRolls.values()].some((roll) => roll.side === actor)) break;
      if (tabletopOverrideQueue.enabled && getActivePrompt() !== null) break;
      const legal = wotrAdapter.legalActions(state, actor);
      if (legal.length === 0) break;
      const action = chooseAction(state, actor, legal, aiRng);
      if (!applyLocalAction(action, actor)) break;
    }
  };

  const replayPendingCombatAction = (): void => {
    const pending = pendingCombatReplay;
    if (!pending) return;
    const overrideSnapshot = snapshotTabletopOverrideQueue();
    const previewState = (() => {
      try {
        return wotrAdapter.applyAction(clone(pending.beforeState), pending.action, pending.actor);
      } finally {
        restoreTabletopOverrideQueue(overrideSnapshot);
      }
    })();
    const missing = missingPhysicalCombatRolls(pending.beforeState, previewState);
    if (missing.length > 0) {
      pending.promptIds = new Set(missing.map((roll) => roll.id));
      for (const roll of missing) {
        queuedRollPromptIds.add(roll.id);
        enqueuePrompt(buildRollCombatDicePrompt(roll.side, roll.count, roll.id));
      }
      return;
    }

    let afterState: GameState;
    try {
      afterState = wotrAdapter.applyAction(clone(pending.beforeState), pending.action, pending.actor);
    } catch (error) {
      restoreTabletopOverrideQueue(overrideSnapshot);
      throw error;
    }
    pendingCombatReplay = null;
    commitAppliedAction(pending.beforeState, afterState, pending.action);
    if (aiSide && pending.actor === human) oppLogSeq = tailSeq();
    if (aiSide && resultMarks(state) !== pending.marksBefore
      && wotrAdapter.currentActor(state) === aiSide) aiHeld = true;
    runAI();
    stampNow();
    persistNow();
    notifyStateListeners();
  };

  setPhysicalCombatRollQueuedHandler((promptId) => {
    const pending = pendingCombatReplay;
    if (!pending || !pending.promptIds.delete(promptId)) return;
    if (pending.promptIds.size === 0) {
      try {
        replayPendingCombatAction();
      } catch (error) {
        pending.promptIds.add(promptId);
        throw error;
      }
    }
  });
  let promptsJustCleared = false;
  setPendingDrawsCanceledHandler(() => {
    if (aiSide) syncAiHandSlots(state, aiSide, true);
  });
  setPromptClearHandler(() => {
    promptsJustCleared = true;
    pendingActionRolls.clear();
    if (aiSide) syncAiHandSlots(state, aiSide);
    if (!pendingCombatReplay) return;
    pendingCombatReplay = null;
    notifyStateListeners();
  });
  unsubscribeActivePrompts = subscribePrompts(() => {
    const wasCleared = promptsJustCleared;
    promptsJustCleared = false;
    if (!tabletopOverrideQueue.enabled || !aiSide) return;
    let changed = false;
    if (!wasCleared && flushCompletedDrawSwaps(state, aiSide)) {
      persistNow();
      changed = true;
    }
    if (getActivePrompt() === null && wotrAdapter.currentActor(state) === aiSide) {
      const before = tailSeq();
      runAI();
      if (tailSeq() !== before) {
        stampNow();
        persistNow();
      }
      changed = true;
    }
    if (changed) notifyStateListeners();
  });

  const actionFaceNames: Record<DieFace, string> = {
    character: 'Character',
    army: 'Army',
    muster: 'Muster',
    event: 'Event',
    armyMuster: 'Army/Muster',
    will: 'Will of the West',
    eye: 'Eye',
  };
  setPhysicalActionRollApplier((promptId, side, dice) => {
    const pending = pendingActionRolls.get(promptId);
    if (!pending || pending.side !== side || pending.count !== dice.length) {
      throw new Error('This Action Dice prompt no longer matches a pending roll.');
    }
    if (state.turn !== pending.turn) throw new Error('This Action Dice prompt is from an earlier turn.');
    const entry = state.log.find((logEntry) => logEntry.seq === pending.logSeq);
    if (!entry || entry.kind !== 'roll' || !entry.payload || typeof entry.payload !== 'object') {
      throw new Error('The Action Dice roll is no longer available to update.');
    }

    const physicalEyes = side === 'shadow' ? dice.filter((face) => face === 'eye').length : 0;
    state.dice[side] = side === 'shadow' ? dice.filter((face) => face !== 'eye') : [...dice];
    if (side === 'shadow') state.hunt.box = pending.huntBoxBase + physicalEyes;

    const payload = { ...(entry.payload as Record<string, unknown>) };
    if (side === 'fp') {
      payload.fp = [...dice];
    } else {
      payload.shadow = dice.filter((face) => face !== 'eye');
      payload.eyes = physicalEyes;
      payload.huntBox = state.hunt.box;
    }
    entry.payload = payload;
    const sideLabel = side === 'fp' ? 'Free Peoples' : 'Shadow';
    const verb = side === 'fp' ? 'roll' : 'rolls';
    const faces = dice.map((face) => actionFaceNames[face]).join(', ');
    entry.msg = `${sideLabel} ${verb} ${dice.length} ${dice.length === 1 ? 'die' : 'dice'}${faces ? ` [${faces}]` : ''}`;
    pendingActionRolls.delete(promptId);
    runAI();
    stampNow();
    persistNow();
    notifyStateListeners();
  });

  // Where the "what happened while you were away" summary begins — the first entry
  // the current viewer didn't cause — kept as the `seq` of the last entry BEFORE it.
  // It used to be a log INDEX, but the in-state log is capped (engine/log.ts): once a
  // game reaches the cap, appending drops the oldest entry and the length stops
  // growing, so "the log is longer than where the summary starts" never held again —
  // late in a long game the summary vanished, and a move the AI made on a refresh was
  // neither saved nor time-stamped. `seq` survives the cap. vs-AI: just after the human's
  // action (summary = the AI's turn). Hotseat: before the acting player's action (so
  // the NEXT player sees that turn). Surfaced on the view for the TurnSummary UI.
  // On resume, keep the boundary the saved game had and treat the session as already
  // opened, so reloading mid-turn does not wipe a pending "while you were away" summary.
  const tailSeq = (): number => state.log[state.log.length - 1]?.seq ?? 0;
  const entriesThrough = (seq: number): number => state.log.filter((e) => e.seq <= seq).length;
  // A save from before the switch holds the index; its log is the one it indexed.
  let oppLogSeq = resume ? (resume.oppLogSeq ?? resume.state.log[resume.oppLogStart - 1]?.seq ?? 0) : 0;
  let opened = !!resume;

  // Undo history: a snapshot of the state + its fingerprint taken just BEFORE each
  // action the controlling human takes. Undo restores the most recent snapshot.
  const history: Array<{ state: GameState; fp: string }> = [];
  const HISTORY_CAP = 300;

  const snapshot = (): ViewResult => {
    const actor = wotrAdapter.currentActor(state) as Side | null;
    const over = !!wotrAdapter.result?.(state);
    // vs-AI: always show the human's view, and it's their turn only when they're up.
    // hotseat: show whoever is currently up (they control this screen).
    const viewer: Side = aiSide ? human : (actor ?? 'fp');
    const view = wotrAdapter.viewFor(state, viewer) as GameState;
    // The view's log is REDACTED (opponent-side-tagged entries are stripped, same rule
    // as redact.ts), so the summary's start is counted in the redacted log's index
    // space: a full-log index there shows the wrong entries — or, once enough hidden
    // entries pile up (e.g. the Shadow's combat-card plays by turn 2), an index PAST
    // the end, and the "while you waited" summary silently shows nothing.
    const redactedBoundary = state.log.filter((e) => e.seq <= oppLogSeq && (e.side == null || e.side === viewer)).length;
    (view as unknown as { oppLogStart: number }).oppLogStart = redactedBoundary;
    return { view, yourTurn: !over && (aiSide ? actor === human : true), turn: state.turn, gameOver: over, you: viewer };
  };

  return {
    mode: aiSide ? 'vs-ai' : 'hotseat',
    aiSide,
    resyncOpeningHand: resyncOpeningHandForClient,
    gameKey: logKey,
    subscribeMoves: (onChange) => {
      stateListeners.add(onChange);
      return () => stateListeners.delete(onChange);
    },
    // Opening sets the marker to "nothing new"; later refreshes must NOT reset it
    // (in local play the opponent acts inside submit, so a poll mustn't wipe the
    // pending summary).
    fetch: async () => {
      if (tabletopOverrideQueue.enabled && state.usedDice.fp.length === 0 && state.usedDice.shadow.length === 0) {
        enqueuePhysicalRollPrompts(state.log.filter((entry) => entry.kind === 'roll' && entry.turn === state.turn));
      }
      const before = tailSeq();
      runAI();
      const firstOpen = !opened;
      if (firstOpen) { oppLogSeq = tailSeq(); opened = true; }
      // Persist on the very first open too, not just on a move: a game the player
      // started but has not yet acted in is still a game, and losing it to a reload is
      // the exact complaint this exists to fix.
      if (firstOpen || tailSeq() !== before) { stampNow(); persistNow(); }
      return snapshot();
    },
    submit: async (action: WotrAction) => {
      if (pendingCombatReplay) {
        throw new Error('Complete the physical Combat Dice prompt before submitting another action.');
      }
      const before = tailSeq();
      const actor = wotrAdapter.currentActor(state) as Side | null;
      if (actor && (!aiSide || actor === human)) {
        // Snapshot the pre-action state so this step can be undone.
        history.push({ state: clone(state), fp: fingerprint(state) });
        if (history.length > HISTORY_CAP) history.shift();
        const marks = resultMarks(state);
        const committed = applyLocalAction(action, actor);
        if (committed && aiSide && resultMarks(state) !== marks && wotrAdapter.currentActor(state) === aiSide) aiHeld = true;
      }
      const afterHuman = tailSeq();
      runAI();                                            // then let the AI take its turn(s)
      oppLogSeq = aiSide ? afterHuman : before;         // vs-AI: AI's entries; hotseat: the acting player's turn (for the next viewer)
      stampNow();
      persistNow();
      return snapshot();
    },
    /** True while the AI is waiting for the human to see a result (see aiHeld). */
    aiHeld: () => aiHeld,
    /** The human has seen their results: let the AI take its turn(s). */
    resumeAI: async () => {
      if (!aiHeld) return snapshot();
      aiHeld = false;
      const before = tailSeq();
      runAI();
      if (tailSeq() !== before) { stampNow(); persistNow(); }
      return snapshot();
    },
    legalActions: async () => {
      if (pendingCombatReplay) return [];
      const actor = wotrAdapter.currentActor(state) as Side | null;
      if (!actor || (aiSide && actor !== human)) return [];
      return wotrAdapter.legalActions(state, actor);
    },
    logTimes: async () => logTimes.map((t) => ({ seq: t.seq, at: new Date(t.at).toISOString() })),
    undoStatus: () => {
      if (pendingCombatReplay) return { canUndo: false, foreknowledge: false };
      const prev = history[history.length - 1];
      if (!prev) return { canUndo: false, foreknowledge: false };
      const foreknowledge = prev.fp !== fingerprint(state);
      // Allowed in every local mode — vs AI and hotseat alike (John, 2026-09-14: a
      // hotseat player testing lines wants it; both players share the screen, so the
      // re-decision happens in plain sight). Flagged so the UI warns and the log records it.
      return { canUndo: true, foreknowledge };
    },
    undo: async () => {
      if (pendingCombatReplay) return snapshot();
      const prev = history[history.length - 1];
      if (!prev) return snapshot();
      const foreknowledge = prev.fp !== fingerprint(state);
      history.pop();
      state = prev.state;
      aiHeld = false; // back before the action whose result held the AI
      pruneStaleDrawSwaps(state, aiSide);
      // Record a foreknowledge undo on the (restored) log so it's visible that the
      // player re-decided after seeing a random outcome.
      // In hotseat the undoer is whoever is to act in the restored state, not the fixed
      // `human` seat (which is always Free Peoples there). The entry is PUBLIC (side
      // null): a side-tagged entry is secret to that seat, which would hide the record
      // from exactly the hotseat opponent it exists to inform. It names no hidden info.
      const undoer: Side = aiSide ? human : ((wotrAdapter.currentActor(state) as Side | null) ?? human);
      if (foreknowledge) log(state, null, 'undo', `${sideName(undoer)} used a foreknowledge undo — re-deciding after seeing a random outcome (dice/cards).`);
      oppLogSeq = tailSeq();
      opened = true;
      stampNow(); // also prunes stamps past the restored log's end
      persistNow();
      return snapshot();
    },
    // Local play has no server-side game, so reports go to the public /api/report
    // endpoint (same-origin on the deployed site; the CORS-open deployed endpoint
    // from the local dev client, which has no Functions runtime).
    // Never-silent report via the framework helper (resolves only on a confirmed
    // reportId; throws on any failure). Local play has no server game, so it posts to
    // the public /api/report endpoint with the seat/turn for context.
    // Attach the game log so a LOCAL report is triage-driven (no opponent to
    // protect in solo/AI/hotseat play — the reporter already sees the whole game).
    report: (body) => {
      // Attach a STATE SNAPSHOT for triage: the reporter's redacted view + the legal
      // actions available right now. Makes "option X isn't offered" bugs diagnosable
      // without a repro — we can see whether X was in legalActions and why. It's the
      // reporter's OWN view (no hidden opponent info beyond what they already see).
      const seat = aiSide ? human : (wotrAdapter.currentActor(state) ?? human);
      const cur = wotrAdapter.currentActor(state);
      let stateSnap = '';
      try {
        // Client context (mode, viewport, UI-summary state) so triage doesn't have to
        // guess the setup — a "no pop-up" / "layout looks wrong" report is only
        // diagnosable if we know vs-AI vs hotseat and the screen size it was seen on.
        const w = typeof window !== 'undefined' ? window : undefined;
        const client = {
          mode: aiSide ? 'vs-ai' : 'hotseat',
          humanSide: human, aiSide: aiSide ?? null,
          yourTurn: aiSide ? cur === human : true,
          oppLogSeq, // log seq the "while you waited" summary starts after
          viewport: w ? { w: w.innerWidth, h: w.innerHeight, dpr: w.devicePixelRatio } : null,
          userAgent: (typeof navigator !== 'undefined' ? navigator.userAgent : '').slice(0, 200),
        };
        stateSnap = JSON.stringify({
          seat, currentActor: cur, client,
          legalActions: cur ? wotrAdapter.legalActions(state, cur) : [],
          view: wotrAdapter.viewFor(state, seat),
        }).slice(0, 200000);
      } catch { /* never let snapshotting block a report */ }
      return submitReportViaHttp(REPORT_ENDPOINT, { ...body, you: seat, turn: state.turn, log: (state.log ?? []).slice(-2000), snapshot: stateSnap });
    },
  };
}

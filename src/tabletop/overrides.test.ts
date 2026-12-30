import { beforeEach, describe, expect, it } from 'vitest';
import { createGame } from '../engine/setup';
import { startGame } from '../adapter/wotrAdapter';
import { makeLocalClient } from '../online/localClient';
import {
  aiHandSlots,
  applyPendingDrawSwap,
  cancelPendingDrawSwaps,
  consumeAiHandSlot,
  enqueueAiPlayedSlot,
  ingestScannedEvents,
  recordPendingDrawSwap,
  rememberRecoverDraws,
  resetTabletopCardTracking,
  resyncOpeningHand,
  resyncRecoverDraws,
  setTabletopOverridesEnabled,
  type TabletopScanEvent,
} from './overrides';
import {
  advancePrompt,
  buildMidTurnDrawPrompt,
  buildOpeningHandPrompts,
  buildRecoverDrawPrompts,
  clearPrompts,
  enqueuePrompt,
  getActivePrompt,
  setPromptQueue,
} from './prompts';

function makeScanEvent(cardId: string, mode: 'ai_draw' | 'public_play' = 'ai_draw'): TabletopScanEvent {
  return {
    mode,
    scanner_id: cardId,
    engine_id: cardId,
    engine_kind: 'event',
    score: 42,
    timestamp: '2026-12-30T12:00:00.000Z',
  };
}

describe('tabletop scanner card ID locking & release', () => {
  beforeEach(() => {
    clearPrompts();
    resetTabletopCardTracking();
    setTabletopOverridesEnabled(true);
  });

  it('does not burn card IDs on wrong-deck or wrong-side scans so they can be drawn later', () => {
    setPromptQueue(buildOpeningHandPrompts('shadow'));

    // Step 1/4 expects Shadow Character; accidentally scan Shadow Strategy and FP Character
    const wrongDeck = ingestScannedEvents([makeScanEvent('sh-str-01', 'ai_draw')], 'shadow');
    expect(wrongDeck.accepted).toBe(0);
    expect(wrongDeck.warning).toBe('Wrong card type for this step.');
    expect(wrongDeck.releasedCardIds).toEqual(['sh-str-01']);

    const wrongSide = ingestScannedEvents([makeScanEvent('fp-char-01', 'ai_draw')], 'shadow');
    expect(wrongSide.accepted).toBe(0);
    expect(wrongSide.warning).toBe('Wrong card type for this step.');
    expect(wrongSide.releasedCardIds).toEqual(['fp-char-01']);

    // Step 1/4: valid Shadow Character scan
    const step1 = ingestScannedEvents([makeScanEvent('sh-char-01', 'ai_draw')], 'shadow');
    expect(step1.accepted).toBe(1);
    expect(step1.warning).toBeNull();

    // Step 2/4 expects Shadow Strategy: previously rejected sh-str-01 must still be accepted
    const step2 = ingestScannedEvents([makeScanEvent('sh-str-01', 'ai_draw')], 'shadow');
    expect(step2.accepted).toBe(1);
    expect(step2.warning).toBeNull();

    // Step 3/4 expects FP Character: previously rejected fp-char-01 must still be accepted
    const step3 = ingestScannedEvents([makeScanEvent('fp-char-01', 'public_play')], 'shadow');
    expect(step3.accepted).toBe(1);
    expect(step3.warning).toBeNull();

    // Once legitimately accepted, a true duplicate scan is still rejected and NOT released
    const step4Dup = ingestScannedEvents([makeScanEvent('fp-str-01', 'public_play')], 'shadow');
    expect(step4Dup.accepted).toBe(1);
    const actualDup = ingestScannedEvents([makeScanEvent('sh-str-01', 'ai_draw')], 'shadow');
    expect(actualDup.accepted).toBe(0);
    expect(actualDup.releasedCardIds).toEqual([]);
  });

  it('releases unconsumed card IDs when a scan wizard is canceled mid-way', () => {
    setPromptQueue(buildOpeningHandPrompts('shadow'));
    const step1 = ingestScannedEvents([makeScanEvent('sh-char-02', 'ai_draw')], 'shadow');
    expect(step1.accepted).toBe(1);
    expect(aiHandSlots).toEqual([]);

    clearPrompts();
    cancelPendingDrawSwaps();

    // Restarting the opening wizard must allow scanning sh-char-02 again
    setPromptQueue(buildOpeningHandPrompts('shadow'));
    const retryStep1 = ingestScannedEvents([makeScanEvent('sh-char-02', 'ai_draw')], 'shadow');
    expect(retryStep1.accepted).toBe(1);
    expect(retryStep1.warning).toBeNull();
  });
});

describe('aiHandSlots tracking & slot drift prevention', () => {
  beforeEach(() => {
    clearPrompts();
    resetTabletopCardTracking();
    setTabletopOverridesEnabled(true);
  });

  it('never exceeds state.cards[aiSide].hand.length across resyncs, failed swaps, and multi-card removals', () => {
    const state = startGame(createGame({ seed: 101 }));
    // Pick deterministic cards from draw piles for opening hand
    const aiChar1 = state.cards.shadow.draw.character[0]!;
    const aiStr1 = state.cards.shadow.draw.strategy[0]!;
    const fpChar1 = state.cards.fp.draw.character[0]!;
    const fpStr1 = state.cards.fp.draw.strategy[0]!;

    setPromptQueue(buildOpeningHandPrompts('shadow'));
    ingestScannedEvents([
      makeScanEvent(aiChar1, 'ai_draw'),
      makeScanEvent(aiStr1, 'ai_draw'),
      makeScanEvent(fpChar1, 'public_play'),
      makeScanEvent(fpStr1, 'public_play'),
    ], 'shadow');

    // No premature pushes before resyncOpeningHand runs
    expect(aiHandSlots).toEqual([]);

    const openRes = resyncOpeningHand(state, 'shadow');
    expect(openRes).toEqual({ synced: 4, missing: 0 });
    expect(aiHandSlots).toEqual([aiChar1, aiStr1]);
    expect(aiHandSlots.length).toBe(state.cards.shadow.hand.length);

    // Simulate 3 mid-turn draws (hand grows to 5 cards) + 1 failed swap attempt
    for (let i = 0; i < 3; i++) {
      const placeholder = state.cards.shadow.draw.character.shift()!;
      state.cards.shadow.hand.push(placeholder);
      const scanned = state.cards.shadow.draw.character[0]!;
      const pid = `mid-turn-draw-1-${i + 1}`;
      recordPendingDrawSwap(pid, 'shadow', 'character', placeholder);
      enqueuePrompt(buildMidTurnDrawPrompt('shadow', 'character', pid, true));
      ingestScannedEvents([makeScanEvent(scanned, 'ai_draw')], 'shadow');
      const swapRes = applyPendingDrawSwap(state, pid, 'shadow');
      expect(swapRes).toEqual({ synced: 1, missing: 0 });
    }
    expect(state.cards.shadow.hand.length).toBe(5);
    expect(aiHandSlots.length).toBe(5);
    expect(aiHandSlots).toEqual(state.cards.shadow.hand);

    // Inject a phantom stale card into aiHandSlots and remove the 5th card: slot index must NOT be #6 (index 5)
    const handBeforeSingle = [...state.cards.shadow.hand];
    aiHandSlots.unshift('sh-str-24');
    const fifthCard = state.cards.shadow.hand.pop()!;
    enqueueAiPlayedSlot('shadow', fifthCard, handBeforeSingle, 'played');
    const singlePrompt = getActivePrompt();
    expect(singlePrompt?.kind).toBe('ai_played_slot');
    if (singlePrompt?.kind === 'ai_played_slot') {
      expect(singlePrompt.slotIndex).toBe(4); // Slot #5 (0-based 4), never Slot #6
      consumeAiHandSlot(singlePrompt.cardId);
      advancePrompt();
    }
    expect(aiHandSlots.length).toBe(state.cards.shadow.hand.length);

    // Multi-card removal in one action (e.g. play slot #2 and discard last card):
    // after pulling slot #2 and sliding left, the 4th card becomes slot #3 (0-based 2), not slot #4!
    const handBeforeMulti = [...state.cards.shadow.hand]; // 4 cards
    const secondCard = handBeforeMulti[1]!;
    const fourthCard = handBeforeMulti[3]!;
    state.cards.shadow.hand = [handBeforeMulti[0]!, handBeforeMulti[2]!];

    enqueueAiPlayedSlot('shadow', secondCard, handBeforeMulti, 'played');
    enqueueAiPlayedSlot('shadow', fourthCard, handBeforeMulti, 'discarded');

    const p1 = getActivePrompt();
    expect(p1?.kind).toBe('ai_played_slot');
    if (p1?.kind === 'ai_played_slot') {
      expect(p1.slotIndex).toBe(1); // Slot #2 of 4
      consumeAiHandSlot(p1.cardId);
      advancePrompt();
    }
    const p2 = getActivePrompt();
    expect(p2?.kind).toBe('ai_played_slot');
    if (p2?.kind === 'ai_played_slot') {
      expect(p2.slotIndex).toBe(2); // Slot #3 of remaining 3 cards
      consumeAiHandSlot(p2.cardId);
      advancePrompt();
    }
    expect(aiHandSlots).toEqual(state.cards.shadow.hand);
  });

  it('handles partial turn-recovery draws without adding phantom AI slots', () => {
    const state = startGame(createGame({ seed: 202 }));
    const beforeState = JSON.parse(JSON.stringify(state)) as typeof state;
    resyncOpeningHand(state, 'shadow');

    // Simulate Turn 2 where AI Character deck was empty so AI only drew 1 Strategy card
    const newAiStr = state.cards.shadow.draw.strategy.shift()!;
    state.cards.shadow.hand.push(newAiStr);
    const newFpChar = state.cards.fp.draw.character.shift()!;
    const newFpStr = state.cards.fp.draw.strategy.shift()!;
    state.cards.fp.hand.push(newFpChar, newFpStr);

    const drawnSlots = rememberRecoverDraws(state, 2, beforeState);
    const prompts = buildRecoverDrawPrompts('shadow', 2, drawnSlots);
    expect(prompts.map((p) => p.id)).toEqual([
      'recover-draw-2-ai-strategy',
      'recover-draw-2-fp-character',
      'recover-draw-2-fp-strategy',
    ]);
    setPromptQueue(prompts);

    const scannedAiStr = state.cards.shadow.draw.strategy[0]!;
    const scannedFpChar = state.cards.fp.draw.character[0]!;
    const scannedFpStr = state.cards.fp.draw.strategy[0]!;
    ingestScannedEvents([
      makeScanEvent(scannedAiStr, 'ai_draw'),
      makeScanEvent(scannedFpChar, 'public_play'),
      makeScanEvent(scannedFpStr, 'public_play'),
    ], 'shadow');

    const res = resyncRecoverDraws(state, 'shadow', 2);
    expect(res).toEqual({ synced: 3, missing: 0 });
    expect(state.cards.shadow.hand.length).toBe(3);
    expect(aiHandSlots.length).toBe(3);
    expect(aiHandSlots).toEqual(state.cards.shadow.hand);
  });

  it('flushes completed opening scans in localClient before AI acts when AI goes first', async () => {
    const client = makeLocalClient(303, { aiSide: 'fp' });
    setPromptQueue(buildOpeningHandPrompts('fp'));

    // Scan 4 opening cards while AI ('fp') is the current actor in Fellowship phase
    ingestScannedEvents([
      makeScanEvent('fp-char-05', 'ai_draw'),
      makeScanEvent('fp-str-05', 'ai_draw'),
      makeScanEvent('sh-char-05', 'public_play'),
      makeScanEvent('sh-str-05', 'public_play'),
    ], 'fp');

    // Subsequent UI resync call still receives the cached sync result cleanly
    const uiResult = client.resyncOpeningHand?.();
    expect(uiResult).toEqual({ synced: 4, missing: 0 });
    const view = await client.fetch();
    expect(view.view.cards.shadow.hand).toContain('sh-char-05');
    expect(view.view.cards.shadow.hand).toContain('sh-str-05');
  });
});

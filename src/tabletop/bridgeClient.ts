import {
  aiHandSlots,
  ingestScannedEvents,
  setReleasedCardIdsHandler,
  setTabletopOverridesEnabled,
  tabletopOverrideQueue,
  type TabletopScanEvent,
} from './overrides';
import type { Side } from '../engine/types';
import { clearPrompts, getActivePrompt, subscribePrompts } from './prompts';

const SCANS_URL = 'http://127.0.0.1:8765/api/scans';
const PROMPT_URL = 'http://127.0.0.1:8765/api/prompt';
const RESET_URL = 'http://127.0.0.1:8765/api/reset';
const POLL_INTERVAL_MS = 1000;

export interface TabletopBridgeSnapshot {
  connected: boolean;
  enabled: boolean;
  queuedOverrideCounts: {
    actionRolls: number;
    huntTiles: number;
    huntRolls: number;
    combatRolls: number;
    cardDraws: number;
  };
  aiHandSlotCount: number;
  scanWarning: string | null;
}

const listeners = new Set<() => void>();
let connected = false;
let aiSide: Side | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let warningTimer: ReturnType<typeof setTimeout> | null = null;
let inFlight = false;
let generation = 0;
let promptRevision = 0;
let syncedPromptRevision = -1;
let syncingPrompt = false;
let scanWarning: string | null = null;
let gameId: string | null = null;
const pendingReleaseCardIds = new Set<string>();

function createSnapshot(): TabletopBridgeSnapshot {
  return {
    connected,
    enabled: tabletopOverrideQueue.enabled,
    queuedOverrideCounts: {
      actionRolls: tabletopOverrideQueue.actionRolls.length,
      huntTiles: tabletopOverrideQueue.huntTiles.length,
      huntRolls: tabletopOverrideQueue.huntRolls.length,
      combatRolls: tabletopOverrideQueue.combatRolls.length,
      cardDraws: tabletopOverrideQueue.cardDraws.length,
    },
    aiHandSlotCount: aiHandSlots.length,
    scanWarning,
  };
}

let snapshot = createSnapshot();

function publish(): void {
  snapshot = createSnapshot();
  for (const listener of listeners) listener();
}

function setScanWarning(warning: string | null): void {
  scanWarning = warning;
  if (warningTimer !== null) {
    clearTimeout(warningTimer);
    warningTimer = null;
  }
}

export function dismissScanWarning(): void {
  if (scanWarning === null) return;
  setScanWarning(null);
  publish();
}

export async function resetTabletopScanner(): Promise<void> {
  try {
    const response = await fetch(RESET_URL, { method: 'POST' });
    if (!response.ok) throw new Error('Bridge reset failed');
    pendingReleaseCardIds.clear();
    setScanWarning(null);
    connected = true;
  } catch {
    if (tabletopOverrideQueue.enabled) connected = false;
  } finally {
    publish();
  }
}

async function pushActivePrompt(): Promise<void> {
  if (!tabletopOverrideQueue.enabled || syncingPrompt) return;
  syncingPrompt = true;
  try {
    while (syncedPromptRevision !== promptRevision || pendingReleaseCardIds.size > 0) {
      const revision = promptRevision;
      const releaseCardIds = [...pendingReleaseCardIds];
      const response = await fetch(PROMPT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: getActivePrompt(), gameId, aiSide, releaseCardIds }),
      });
      if (!response.ok) throw new Error('Bridge prompt sync failed');
      for (const id of releaseCardIds) pendingReleaseCardIds.delete(id);
      syncedPromptRevision = revision;
    }
  } catch {
    if (tabletopOverrideQueue.enabled) connected = false;
  } finally {
    syncingPrompt = false;
    publish();
  }
}

setReleasedCardIdsHandler((cardIds) => {
  if (cardIds.length === 0) return;
  for (const id of cardIds) pendingReleaseCardIds.add(id);
  promptRevision++;
  if (tabletopOverrideQueue.enabled) void pushActivePrompt();
});

subscribePrompts(() => {
  promptRevision++;
  void pushActivePrompt();
});

function isScanEvent(value: unknown): value is TabletopScanEvent {
  if (!value || typeof value !== 'object') return false;
  const event = value as Record<string, unknown>;
  return (event.mode === 'ai_draw' || event.mode === 'public_play')
    && typeof event.scanner_id === 'string'
    && typeof event.engine_id === 'string'
    && typeof event.engine_kind === 'string'
    && typeof event.score === 'number'
    && typeof event.timestamp === 'string';
}

async function pollScans(): Promise<void> {
  if (!tabletopOverrideQueue.enabled || inFlight) return;
  inFlight = true;
  const requestGeneration = generation;
  try {
    const response = await fetch(SCANS_URL, { cache: 'no-store' });
    if (!response.ok) throw new Error('Bridge request failed');
    const body: unknown = await response.json();
    if (!Array.isArray(body) || !body.every(isScanEvent)) throw new Error('Invalid bridge response');
    if (requestGeneration !== generation || !tabletopOverrideQueue.enabled) return;
    const result = ingestScannedEvents(body, aiSide);
    if (body.length > 0) setScanWarning(result.warning);
    connected = true;
    if (syncedPromptRevision !== promptRevision) void pushActivePrompt();
  } catch {
    if (requestGeneration === generation && tabletopOverrideQueue.enabled) connected = false;
  } finally {
    inFlight = false;
    publish();
  }
}

export function getTabletopBridgeSnapshot(): TabletopBridgeSnapshot {
  return snapshot;
}

export function subscribeTabletopBridge(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function refreshTabletopBridgeSnapshot(): void {
  publish();
}

export function setTabletopBridgeAiSide(side: Side | null): void {
  if (aiSide === side) return;
  aiSide = side;
  promptRevision++;
  if (tabletopOverrideQueue.enabled) void pushActivePrompt();
}

export function setTabletopBridgeGameId(id: string): void {
  if (gameId === id) return;
  gameId = id;
  pendingReleaseCardIds.clear();
  generation++;
  promptRevision++;
  if (tabletopOverrideQueue.enabled) void pushActivePrompt();
}

export function setTabletopModeEnabled(enabled: boolean, side: Side | null = aiSide): void {
  aiSide = side;
  if (tabletopOverrideQueue.enabled === enabled) {
    publish();
    return;
  }
  generation++;
  setTabletopOverridesEnabled(enabled);
  if (enabled) {
    connected = false;
    promptRevision++;
    void pushActivePrompt();
    void pollScans();
    timer = setInterval(() => { void pollScans(); }, POLL_INTERVAL_MS);
  } else {
    if (timer !== null) clearInterval(timer);
    timer = null;
    connected = false;
    clearPrompts();
  }
  publish();
}

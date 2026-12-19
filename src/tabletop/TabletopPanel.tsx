import { useEffect, useState, useSyncExternalStore } from 'react';
import type { DieFace, Side } from '../engine/types';
import {
  getTabletopBridgeSnapshot,
  refreshTabletopBridgeSnapshot,
  setTabletopBridgeAiSide,
  setTabletopModeEnabled,
  subscribeTabletopBridge,
} from './bridgeClient';
import { applyPhysicalActionRoll, cancelPendingDrawSwaps, consumeAiHandSlot, getAiHandSlotCount, getPhysicalDiceConfig, queueActionRoll, queueCombatRoll, queueHuntRoll, queueHuntTile, setPhysicalDiceConfig as savePhysicalDiceConfig, type OpeningHandResyncResult } from './overrides';
import { advancePrompt, buildOpeningHandPrompts, clearPrompts, enqueuePrompt, getActivePrompt, getPromptQueueCount, replaceActivePrompt, setPromptQueue, subscribePrompts } from './prompts';

const ACTION_FACES: DieFace[] = ['character', 'army', 'muster', 'event', 'armyMuster', 'will', 'eye'];

function parseList(value: string): string[] {
  const values = value.split(',').map((part) => part.trim()).filter(Boolean);
  if (values.length === 0) throw new Error('Enter at least one die face.');
  return values;
}

function parseActionFaces(value: string): DieFace[] {
  return parseList(value).map((token) => {
    const face = ACTION_FACES.find((candidate) => candidate === token);
    if (!face) throw new Error(`Unknown action die face: ${token}`);
    return face;
  });
}

function parseD6(value: string): number[] {
  const dice = parseList(value).map(Number);
  if (!dice.every((die) => Number.isInteger(die) && die >= 1 && die <= 6)) {
    throw new Error('Dice must be comma-separated values from 1 to 6.');
  }
  return dice;
}

function parseCount(value: string, label: string): number {
  const count = Number(value);
  if (!Number.isInteger(count) || count < 0) throw new Error(`${label} must be a non-negative integer.`);
  return count;
}

function parseTileRef(value: string): { std: number } | { spec: string } {
  const match = /^(std|spec):(.+)$/.exec(value.trim());
  if (!match) throw new Error('Use std:<index> or spec:<card-id> for a Hunt tile.');
  if (match[1] === 'std') {
    const index = Number(match[2]);
    if (!Number.isInteger(index) || index < 0) throw new Error('Standard tile index must be a non-negative integer.');
    return { std: index };
  }
  return { spec: match[2]! };
}

function setSelectSide(value: string, update: (side: Side) => void): void {
  if (value === 'fp' || value === 'shadow') update(value);
}

export function TabletopPanel({ aiSide = null, onResyncOpeningHand }: {
  aiSide?: Side | null;
  onResyncOpeningHand?: (turn?: number, promptId?: string) => Promise<OpeningHandResyncResult>;
}) {
  const snapshot = useSyncExternalStore(subscribeTabletopBridge, getTabletopBridgeSnapshot);
  const activePrompt = useSyncExternalStore(subscribePrompts, getActivePrompt);
  const promptQueueCount = useSyncExternalStore(subscribePrompts, getPromptQueueCount);
  const [collapsed, setCollapsed] = useState(true);
  const [error, setError] = useState('');
  const [openingStatus, setOpeningStatus] = useState('');
  const [openingHandSynced, setOpeningHandSynced] = useState(false);
  const [previewRetryCount, setPreviewRetryCount] = useState(0);
  const [previewReconnecting, setPreviewReconnecting] = useState(false);
  const [wizardRunning, setWizardRunning] = useState(false);
  const [recoverWizardTurn, setRecoverWizardTurn] = useState<number | null>(null);
  const [midDrawPrompt, setMidDrawPrompt] = useState<{ id: string; isAi: boolean } | null>(null);
  const [physicalDiceConfig, setDiceConfigState] = useState(getPhysicalDiceConfig);
  const [actionRollEntry, setActionRollEntry] = useState<DieFace[]>([]);
  const [combatRollEntry, setCombatRollEntry] = useState('');
  const [scanDeck, setScanDeck] = useState<'character' | 'strategy'>('character');
  const [actionSide, setActionSide] = useState<Side>('fp');
  const [actionDice, setActionDice] = useState('character, armyMuster');
  const [huntLevel, setHuntLevel] = useState('1');
  const [huntRerolls, setHuntRerolls] = useState('0');
  const [huntDice, setHuntDice] = useState('6');
  const [huntRerollDice, setHuntRerollDice] = useState('');
  const [huntTile, setHuntTile] = useState('std:0');
  const [combatSide, setCombatSide] = useState<Side>('fp');
  const [combatDice, setCombatDice] = useState('6');
  const [combatRerollDice, setCombatRerollDice] = useState('');
  const recoverTurnMatch = activePrompt?.kind === 'scan_card'
    ? /^recover-draw-(\d+)-/.exec(activePrompt.id)
    : null;
  const activeRecoverTurn = recoverTurnMatch ? Number(recoverTurnMatch[1]) : null;
  const activeMidDrawPromptId = activePrompt?.kind === 'scan_card' && activePrompt.id.startsWith('mid-turn-draw-')
    ? activePrompt.id
    : null;

  useEffect(() => {
    if (activePrompt?.kind === 'roll_action_dice') setActionRollEntry([]);
    if (activePrompt?.kind === 'roll_combat_dice') setCombatRollEntry('');
  }, [activePrompt?.id]);

  useEffect(() => {
    setPreviewRetryCount(0);
    setPreviewReconnecting(false);
  }, [activePrompt?.id]);
  useEffect(() => {
    if (!previewReconnecting || activePrompt?.kind !== 'scan_card') return;
    const retryTimer = window.setTimeout(() => {
      setPreviewRetryCount((count) => count + 1);
    }, 1000);
    return () => window.clearTimeout(retryTimer);
  }, [activePrompt?.id, activePrompt?.kind, previewReconnecting, previewRetryCount]);

  useEffect(() => {
    setTabletopBridgeAiSide(aiSide);
  }, [aiSide]);
  useEffect(() => () => setTabletopModeEnabled(false), []);
  useEffect(() => {
    if (activeMidDrawPromptId === null || activePrompt?.kind !== 'scan_card') return;
    setMidDrawPrompt({ id: activeMidDrawPromptId, isAi: activePrompt.side === aiSide });
  }, [activeMidDrawPromptId, activePrompt, aiSide]);
  useEffect(() => {
    if (activeRecoverTurn === null) return;
    setRecoverWizardTurn(activeRecoverTurn);
    setWizardRunning(true);
    setOpeningStatus('');
  }, [activeRecoverTurn]);
  useEffect(() => {
    const completedMidDraw = midDrawPrompt !== null && activeMidDrawPromptId !== midDrawPrompt.id
      ? midDrawPrompt
      : null;
    if (completedMidDraw !== null) {
      setMidDrawPrompt(activeMidDrawPromptId !== null && activePrompt?.kind === 'scan_card'
        ? { id: activeMidDrawPromptId, isAi: activePrompt.side === aiSide }
        : null);
      if (!snapshot.enabled || !onResyncOpeningHand) return;
      void onResyncOpeningHand(undefined, completedMidDraw.id).then((result) => {
        refreshTabletopBridgeSnapshot();
        setOpeningStatus(result.missing === 0
          ? (completedMidDraw.isAi ? 'AI draw synced' : 'Draw synced')
          : (completedMidDraw.isAi ? 'AI draw sync failed' : 'Draw sync failed'));
      }).catch(() => {
        setOpeningStatus(completedMidDraw.isAi ? 'AI draw sync failed' : 'Draw sync failed');
      });
      return;
    }
    const completedRecoverTurn = recoverWizardTurn !== null && activeRecoverTurn !== recoverWizardTurn
      ? recoverWizardTurn
      : null;
    if (completedRecoverTurn === null && (!wizardRunning || activePrompt !== null)) return;
    setWizardRunning(false);
    setRecoverWizardTurn(null);
    if (!snapshot.enabled || !onResyncOpeningHand) return;
    void onResyncOpeningHand(completedRecoverTurn ?? undefined).then((result) => {
      refreshTabletopBridgeSnapshot();
      if (completedRecoverTurn !== null) {
        setOpeningStatus(result.missing === 0
          ? `Turn ${completedRecoverTurn} draws synced`
          : `Turn ${completedRecoverTurn}: ${result.missing} draw${result.missing === 1 ? '' : 's'} still missing`);
        return;
      }
      const synced = result.missing === 0;
      setOpeningHandSynced(synced);
      setOpeningStatus(synced
        ? 'Opening hand synced'
        : `${result.missing} opening card${result.missing === 1 ? '' : 's'} still missing`);
    }).catch(() => {
      setOpeningStatus(completedRecoverTurn === null
        ? 'Opening hand sync failed'
        : `Turn ${completedRecoverTurn} draw sync failed`);
    });
  }, [activePrompt, activeMidDrawPromptId, activeRecoverTurn, midDrawPrompt, onResyncOpeningHand, recoverWizardTurn, snapshot.enabled, wizardRunning]);

  const queue = (enqueue: () => void) => {
    try {
      enqueue();
      setError('');
      refreshTabletopBridgeSnapshot();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to queue tabletop override.');
    }
  };
  const updatePhysicalDiceConfig = (kind: 'actionDice' | 'combatDice', player: 'human' | 'ai', enabled: boolean) => {
    const next = {
      ...physicalDiceConfig,
      [kind]: { ...physicalDiceConfig[kind], [player]: enabled },
    };
    savePhysicalDiceConfig(next);
    setDiceConfigState(next);
  };
  const inputStyle = { width: '100%', boxSizing: 'border-box' as const, background: '#100e0b', color: '#eee', border: '1px solid #5a4a2a', borderRadius: 4, padding: '4px 6px', fontSize: 11 };
  const labelStyle = { display: 'block', marginTop: 6, color: '#cbbf9a', fontSize: 11 };
  const buttonStyle = { background: '#3a3326', color: '#f0e9d8', border: '1px solid #5a4a2a', borderRadius: 4, padding: '4px 7px', cursor: 'pointer', fontSize: 11 };
  const bridgeDot = snapshot.enabled ? (snapshot.connected ? '#72c879' : '#d49b4c') : '#827d73';

  return (
    <aside style={{ position: 'fixed', bottom: 16, left: 16, zIndex: 50, width: collapsed ? 'auto' : 300, maxWidth: 'calc(100vw - 32px)', color: '#eee', font: '12px system-ui', background: '#1c1710ee', border: '1px solid #5a4a2a', borderRadius: 8, boxShadow: '0 4px 18px #0009' }}>
      <button aria-label="Toggle Tabletop panel" aria-expanded={!collapsed} title={snapshot.enabled ? (snapshot.connected ? 'Bridge connected' : 'Bridge disconnected') : 'Tabletop Mode disabled'} onClick={() => setCollapsed((value) => !value)} style={{ ...buttonStyle, width: collapsed ? 'auto' : '100%', display: 'flex', alignItems: 'center', gap: 7, border: 0, borderRadius: collapsed ? 999 : 0, textAlign: 'left', padding: '7px 10px' }}>
        <span aria-hidden="true" style={{ width: 8, height: 8, flex: '0 0 8px', borderRadius: '50%', background: bridgeDot }} />
        <span>Tabletop</span>
        {!collapsed && <span aria-hidden="true" style={{ marginLeft: 'auto' }}>−</span>}
      </button>
      {!collapsed && (
        <div style={{ padding: 10, maxHeight: '75vh', overflowY: 'auto' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 7, cursor: 'pointer' }}>
            <input type="checkbox" checked={snapshot.enabled} onChange={(event) => setTabletopModeEnabled(event.currentTarget.checked, aiSide)} />
            Enable Tabletop Mode
          </label>
          <div style={{ marginTop: 7 }}>
            Bridge <span style={{ color: snapshot.connected ? '#8c8' : '#c88' }}>{snapshot.connected ? 'connected' : 'disconnected'}</span>
            <span style={{ color: '#a98' }}> · 127.0.0.1:8765</span>
          </div>
          <div style={{ marginTop: 5, color: '#cbbf9a' }}>
            Queued: action {snapshot.queuedOverrideCounts.actionRolls}, Hunt tiles {snapshot.queuedOverrideCounts.huntTiles}, Hunt rolls {snapshot.queuedOverrideCounts.huntRolls}, Combat {snapshot.queuedOverrideCounts.combatRolls}, cards {snapshot.queuedOverrideCounts.cardDraws}
          </div>
          <div style={{ marginTop: 5, color: '#cbbf9a' }}>
            AI Hand (L→R): {getAiHandSlotCount() === 0
              ? 'empty'
              : Array.from({ length: getAiHandSlotCount() }, (_, slotIndex) => `[${slotIndex + 1}]`).join(' ')}
            {' '}← add new on right
          </div>
          {activePrompt?.kind === 'ai_played_slot' && (
            <div role="alert" style={{ marginTop: 9, padding: 9, background: '#4b351d', border: '2px solid #d49b4c', borderRadius: 5 }}>
              <div style={{ fontWeight: 800, color: '#ffe4a8', marginBottom: 7 }}>{activePrompt.label}</div>
              {promptQueueCount > 0 && <div style={{ marginBottom: 7, color: '#e0cfaa' }}>+{promptQueueCount} more queued</div>}
              <div style={{ display: 'flex', gap: 6 }}>
                <button onClick={() => {
                  consumeAiHandSlot(activePrompt.cardId);
                  advancePrompt();
                  refreshTabletopBridgeSnapshot();
                }} style={buttonStyle}>Matches</button>
                <button onClick={() => {
                  consumeAiHandSlot(activePrompt.cardId);
                  replaceActivePrompt({
                    id: `ai-slot-mismatch-${activePrompt.id}`,
                    kind: 'scan_card',
                    side: activePrompt.side,
                    deck: activePrompt.deck,
                    blind: false,
                    label: `Scan the actual physical card pulled from Slot #${activePrompt.slotIndex + 1}`,
                    mismatch: {
                      playedId: activePrompt.cardId,
                      playedName: activePrompt.cardName,
                      deck: activePrompt.deck,
                    },
                  });
                  refreshTabletopBridgeSnapshot();
                }} style={{ ...buttonStyle, borderColor: '#a84d40', color: '#ffd1c8' }}>Wrong Card — Fix</button>
              </div>
            </div>
          )}
          {activePrompt?.kind === 'scan_card' && (
            <div role="status" style={{ marginTop: 9, padding: 8, background: '#39301d', border: '1px solid #90753c', borderRadius: 5 }}>
              <div style={{ fontWeight: 700 }}>{activePrompt.step ? `Step ${activePrompt.step}: ` : ''}{activePrompt.label}</div>
              {promptQueueCount > 0 && <div style={{ marginTop: 4, color: '#cbbf9a' }}>+{promptQueueCount} more queued</div>}
              <div style={{ marginTop: 8, minHeight: previewReconnecting ? 120 : undefined, border: '1px solid #5a4a2a', borderRadius: 4, background: '#000', overflow: 'hidden' }}>
                <img
                  src={`http://127.0.0.1:8766/stream?t=${activePrompt.id}&retry=${previewRetryCount}`}
                  alt="Card scanner feed"
                  onError={() => setPreviewReconnecting(true)}
                  onLoad={() => setPreviewReconnecting(false)}
                  style={{ display: previewReconnecting ? 'none' : 'block', width: '100%' }}
                />
                {previewReconnecting && (
                  <div role="status" aria-live="polite" style={{ minHeight: 120, display: 'grid', placeItems: 'center', color: '#cbbf9a' }}>
                    Reconnecting camera…
                  </div>
                )}
              </div>
              <button onClick={() => {
                clearPrompts();
                cancelPendingDrawSwaps();
                setWizardRunning(false);
                setRecoverWizardTurn(null);
                setMidDrawPrompt(null);
                setOpeningStatus(activePrompt.id.startsWith('mid-turn-draw-')
                  ? 'Draw scan canceled'
                  : 'Opening hand wizard canceled');
              }} style={{ ...buttonStyle, marginTop: 6 }}>Cancel</button>
            </div>
          )}
          {activePrompt?.kind === 'roll_action_dice' && (
            <div role="status" style={{ marginTop: 9, padding: 8, background: '#39301d', border: '1px solid #90753c', borderRadius: 5 }}>
              <div style={{ fontWeight: 700 }}>{activePrompt.label}</div>
              {promptQueueCount > 0 && <div style={{ marginTop: 4, color: '#cbbf9a' }}>+{promptQueueCount} more queued</div>}
              <div style={{ marginTop: 5 }}>Results: {actionRollEntry.join(', ') || 'none'} ({actionRollEntry.length}/{activePrompt.count})</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 6 }}>
                {ACTION_FACES.filter((face) => face !== 'eye' || activePrompt.side === 'shadow').map((face) => (
                  <button
                    key={face}
                    disabled={actionRollEntry.length >= activePrompt.count
                      || (activePrompt.side === 'shadow' && face === 'will')}
                    onClick={() => setActionRollEntry((faces) => [...faces, face])}
                    style={{ ...buttonStyle, opacity: actionRollEntry.length >= activePrompt.count ? 0.55 : 1 }}
                  >{face}</button>
                ))}
                <button disabled={actionRollEntry.length === 0} onClick={() => setActionRollEntry((faces) => faces.slice(0, -1))} style={buttonStyle}>Undo</button>
              </div>
              <button
                disabled={actionRollEntry.length !== activePrompt.count}
                onClick={() => queue(() => {
                  applyPhysicalActionRoll(activePrompt.id, activePrompt.side, actionRollEntry);
                  advancePrompt();
                })}
                style={{ ...buttonStyle, marginTop: 6, opacity: actionRollEntry.length === activePrompt.count ? 1 : 0.55 }}
              >Submit</button>
            </div>
          )}
          {activePrompt?.kind === 'roll_combat_dice' && (
            <div role="status" style={{ marginTop: 9, padding: 8, background: '#39301d', border: '1px solid #90753c', borderRadius: 5 }}>
              <div style={{ fontWeight: 700 }}>{activePrompt.label}</div>
              {promptQueueCount > 0 && <div style={{ marginTop: 4, color: '#cbbf9a' }}>+{promptQueueCount} more queued</div>}
              <input
                aria-label="Physical combat die results"
                value={combatRollEntry}
                onChange={(event) => setCombatRollEntry(event.currentTarget.value)}
                placeholder="1, 4, 6"
                style={{ ...inputStyle, marginTop: 6 }}
              />
              <button onClick={() => queue(() => {
                const dice = parseD6(combatRollEntry);
                if (dice.length !== activePrompt.count) throw new Error(`Enter exactly ${activePrompt.count} die results.`);
                queueCombatRoll(activePrompt.side, activePrompt.count, dice, [], activePrompt.id);
                advancePrompt();
              })} style={{ ...buttonStyle, marginTop: 6 }}>Submit</button>
            </div>
          )}
          {snapshot.scanWarning && <div role="alert" style={{ marginTop: 7, color: '#f99' }}>{snapshot.scanWarning}</div>}
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginTop: 8 }}>
            <select aria-label="Event card deck to scan" value={scanDeck} onChange={(event) => {
              if (event.currentTarget.value === 'character' || event.currentTarget.value === 'strategy') setScanDeck(event.currentTarget.value);
            }} style={{ ...inputStyle, width: 94 }}>
              <option value="character">Character</option>
              <option value="strategy">Strategy</option>
            </select>
            <button disabled={!snapshot.enabled || wizardRunning} onClick={() => enqueuePrompt({
              id: `manual-fp-draw-${scanDeck}-${Date.now()}`,
              kind: 'scan_card',
              side: 'fp',
              deck: scanDeck,
              blind: false,
              label: `Scan Free Peoples ${scanDeck === 'character' ? 'Character' : 'Strategy'} Event card`,
            })} style={{ ...buttonStyle, opacity: snapshot.enabled && !wizardRunning ? 1 : 0.55 }}>
              Scan FP Draw
            </button>
            <button disabled={!snapshot.enabled || !aiSide || wizardRunning} onClick={() => {
              if (!aiSide) return;
              enqueuePrompt({
                id: `manual-ai-draw-${scanDeck}-${Date.now()}`,
                kind: 'scan_card',
                side: aiSide,
                deck: scanDeck,
                blind: true,
                label: `Scan AI ${scanDeck === 'character' ? 'Character' : 'Strategy'} Event card (blind)`,
              });
            }} style={{ ...buttonStyle, opacity: snapshot.enabled && aiSide && !wizardRunning ? 1 : 0.55 }}>
              Scan AI Draw
            </button>
          </div>
          {!openingHandSynced && <button disabled={!snapshot.enabled || !aiSide || !onResyncOpeningHand || wizardRunning} onClick={() => {
            if (!aiSide) return;
            setOpeningStatus('');
            clearPrompts();
            setPromptQueue(buildOpeningHandPrompts(aiSide));
            setWizardRunning(true);
          }} style={{ ...buttonStyle, marginTop: 8, opacity: snapshot.enabled && aiSide && onResyncOpeningHand && !wizardRunning ? 1 : 0.55 }}>
            Start Opening Hand Wizard
          </button>}
          {openingStatus && <div role="status" style={{ marginTop: 5, color: '#cbbf9a' }}>{openingStatus}</div>}
          {snapshot.enabled && (
            <div style={{ marginTop: 9, borderTop: '1px solid #403522', paddingTop: 5 }}>
              <div style={{ color: '#cbbf9a', marginBottom: 4 }}>Physical dice</div>
              {([
                ['actionDice', 'Action Dice'],
                ['combatDice', 'Combat Dice'],
              ] as const).map(([kind, label]) => (
                <div key={kind} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 3 }}>
                  <span style={{ width: 82, color: '#cbbf9a' }}>{label}</span>
                  {(['human', 'ai'] as const).map((player) => (
                    <label key={player} style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
                      <input
                        type="checkbox"
                        checked={physicalDiceConfig[kind][player]}
                        onChange={(event) => updatePhysicalDiceConfig(kind, player, event.currentTarget.checked)}
                      />
                      {player === 'human' ? 'Human' : 'AI'}
                    </label>
                  ))}
                </div>
              ))}
              <label style={labelStyle}>Action Dice (faces, comma-separated)</label>
              <div style={{ display: 'flex', gap: 5 }}>
                <select value={actionSide} onChange={(event) => setSelectSide(event.currentTarget.value, setActionSide)} style={{ ...inputStyle, width: 82 }}>
                  <option value="fp">Free Peoples</option><option value="shadow">Shadow</option>
                </select>
                <input value={actionDice} onChange={(event) => setActionDice(event.currentTarget.value)} style={inputStyle} />
                <button style={buttonStyle} onClick={() => queue(() => queueActionRoll(actionSide, parseActionFaces(actionDice)))}>Queue</button>
              </div>
              <label style={labelStyle}>Hunt Roll (dice / re-rolls)</label>
              <div style={{ display: 'flex', gap: 4 }}>
                <input aria-label="Hunt level" title="Hunt level" value={huntLevel} onChange={(event) => setHuntLevel(event.currentTarget.value)} style={{ ...inputStyle, width: 42 }} />
                <input aria-label="Hunt re-roll allowance" title="Hunt re-roll allowance" value={huntRerolls} onChange={(event) => setHuntRerolls(event.currentTarget.value)} style={{ ...inputStyle, width: 42 }} />
                <input aria-label="Hunt dice" title="Hunt dice" value={huntDice} onChange={(event) => setHuntDice(event.currentTarget.value)} style={inputStyle} />
                <input aria-label="Hunt re-roll dice" title="Hunt re-roll dice" value={huntRerollDice} onChange={(event) => setHuntRerollDice(event.currentTarget.value)} placeholder="re-rolls" style={inputStyle} />
                <button style={buttonStyle} onClick={() => queue(() => queueHuntRoll(parseCount(huntLevel, 'Hunt level'), parseCount(huntRerolls, 'Hunt re-rolls'), parseD6(huntDice), huntRerollDice.trim() ? parseD6(huntRerollDice) : []))}>Queue</button>
              </div>
              <label style={labelStyle}>Hunt Tile reference</label>
              <div style={{ display: 'flex', gap: 5 }}>
                <input value={huntTile} onChange={(event) => setHuntTile(event.currentTarget.value)} placeholder="std:0 or spec:sh-char-17" style={inputStyle} />
                <button style={buttonStyle} onClick={() => queue(() => queueHuntTile(parseTileRef(huntTile)))}>Queue</button>
              </div>
              <label style={labelStyle}>Combat Dice (dice / re-rolls)</label>
              <div style={{ display: 'flex', gap: 5 }}>
                <select value={combatSide} onChange={(event) => setSelectSide(event.currentTarget.value, setCombatSide)} style={{ ...inputStyle, width: 82 }}>
                  <option value="fp">Free Peoples</option><option value="shadow">Shadow</option>
                </select>
                <input aria-label="Combat dice" title="Combat dice" value={combatDice} onChange={(event) => setCombatDice(event.currentTarget.value)} style={inputStyle} />
                <input aria-label="Combat re-roll dice" title="Combat re-roll dice" value={combatRerollDice} onChange={(event) => setCombatRerollDice(event.currentTarget.value)} placeholder="re-rolls" style={inputStyle} />
                <button style={buttonStyle} onClick={() => queue(() => {
                  const dice = parseD6(combatDice);
                  queueCombatRoll(combatSide, dice.length, dice, combatRerollDice.trim() ? parseD6(combatRerollDice) : []);
                })}>Queue</button>
              </div>
              {error && <div role="alert" style={{ marginTop: 7, color: '#f99' }}>{error}</div>}
            </div>
          )}
        </div>
      )}
    </aside>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { WotrAction } from '../adapter/wotrAction';
import { EVENT_BY_ID, nationName } from '../engine/data';
import type { Deck, DieFace, GameState, Side } from '../engine/types';
import { DieTag } from '../play/ActionPanel';
import {
  combatTitle,
  describeAction,
  dieOptions,
  eventChoiceInModal,
  isCardArmyMoveTarget,
  isCardRecruitTarget,
  isCardRegionPick,
  isSecondMusterTarget,
  trivialDie,
} from '../play/actionText';
import { charName } from '../play/charInfo';
import { backId, useCardArt } from '../play/artCache';
import { FACE } from '../play/DiceTray';
import { aFace, cardName, faceName, inNationOrder, phaseLabel, regionName } from '../play/names';
import { isCardCompanionMove, isSpatial } from '../play/panelFilter';
import {
  getTabletopBridgeSnapshot,
  refreshTabletopBridgeSnapshot,
  resetTabletopScanner,
  setTabletopBridgeAiSide,
  setTabletopModeEnabled,
  subscribeTabletopBridge,
  dismissScanWarning,
} from './bridgeClient';
import {
  applyPhysicalActionRoll,
  cancelPendingDrawSwaps,
  consumeAiHandSlot,
  enqueueAiPlayedSlot,
  getAiHandSlotCount,
  getPhysicalDiceConfig,
  queueActionRoll,
  queueCombatRoll,
  queueHuntRoll,
  queueHuntTile,
  queueRngDice,
  queueRngPick,
  setPhysicalDiceConfig as savePhysicalDiceConfig,
  type OpeningHandResyncResult,
} from './overrides';
import { useTabletopVoice } from './useTabletopVoice';
import { parseActionDiceTokens, parseCombatDiceTokens } from './parseVoiceDice';
import {
  buildCardVoiceCandidates,
  matchVoiceCommand,
  normalizeVoiceText,
  type VoiceCommandCandidate,
} from './parseVoiceCommand';
import {
  advancePrompt,
  buildOpeningHandPrompts,
  buildRecoverDrawPrompts,
  buildHumanCardFixPrompt,
  clearPrompts,
  enqueuePrompt,
  getActivePrompt,
  getPromptQueueCount,
  replaceActivePrompt,
  setPromptQueue,
  subscribePrompts,
} from './prompts';

const ACTION_FACES: DieFace[] = ['character', 'army', 'muster', 'event', 'armyMuster', 'will', 'eye'];

const VOICE_CONFIRM_PHRASES = new Set([
  'ok',
  'okay',
  'continue',
  'mark all',
  'mark all and continue',
  'dismiss',
  'close',
  'done',
  'confirm',
]);

function dieFacePhrases(face: DieFace): string[] {
  switch (face) {
    case 'character':
      return ['character', 'characters'];
    case 'army':
      return ['army'];
    case 'muster':
      return ['muster', 'master', 'mustard'];
    case 'event':
      return ['event', 'events'];
    case 'armyMuster':
      return ['army muster', 'muster army', 'hybrid', 'double', 'both'];
    case 'will':
      return ['will', 'west', 'will of the west'];
    case 'eye':
      return ['eye', 'sauron'];
  }
}

const DIE_BEARING = new Set<WotrAction['kind']>([
  'moveFellowship', 'hideFellowship', 'separateCompanion', 'companionMuster', 'sarumanMuster',
  'drawEvent', 'playEvent', 'diplomaticAction', 'recruitUnit', 'bringMinion',
  'moveArmy', 'attack', 'moveCharacter',
]);

const SIMPLE_PENDING_KINDS = new Set([
  'combatCard', 'combatCardCost', 'combatCasualties', 'valinorCasualties', 'eventCasualties',
  'combatContinue', 'combatRetreat', 'siegeWithdraw', 'siegeExtend', 'combatKill',
  'heroicDeath', 'wordsOfPower', 'whiteRider', 'balrog', 'crebain', 'nazgulStrike',
  'huntDamage', 'huntPreventDraw', 'huntRedraw', 'discardCard', 'guideChoice',
  'bonusDraw', 'guideDraw', 'sorcererDraw', 'lureChoice', 'stormcrowLoss',
  'breakingSep', 'removeExcess', 'wornDiscard',
]);

const SPATIAL_PENDING_KINDS = new Set([
  'revealMove', 'separateMove', 'retreatTo', 'preCombatRetreat', 'eaglesRefuge', 'cardRetreat', 'placeGandalf',
]);

function parseList(value: string): string[] {
  const values = value.split(',').map((part) => part.trim()).filter(Boolean);
  if (values.length === 0) throw new Error('Enter at least one value.');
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

function isSpatialAction(a: WotrAction): boolean {
  if (isSpatial(a)) return true;
  switch (a.kind) {
    case 'declareFellowship':
    case 'recruitUnit':
    case 'moveCharacter':
    case 'separateCompanion':
    case 'separateMove':
    case 'retreatTo':
    case 'preCombatRetreat':
    case 'eaglesRefuge':
    case 'cardRetreat':
    case 'revealMove':
    case 'placeGandalf':
    case 'bringMinion':
      return true;
    case 'recruitSecond':
      return isSecondMusterTarget(a);
    case 'armyMove2':
      return !a.done && !!a.from;
    case 'eventTarget':
      if (a.done) return false;
      return isCardRecruitTarget(a)
        || isCardArmyMoveTarget(a)
        || isCardRegionPick(a)
        || (!!a.region && !!a.companion)
        || (!!a.from && !!a.companion && !a.region)
        || (a.mode === 'attack' && !!a.from && a.from === a.to)
        || isCardCompanionMove(a);
    default:
      return false;
  }
}

function spatialActionSummary(actions: WotrAction[]): string[] {
  const labels = new Set<string>();
  for (const a of actions) {
    if (!isSpatialAction(a)) continue;
    switch (a.kind) {
      case 'declareFellowship': labels.add('Declare Fellowship'); break;
      case 'moveArmy': case 'armyMove2': labels.add('Move Army'); break;
      case 'attack': labels.add('Attack / Assault'); break;
      case 'recruitUnit': case 'recruitSecond': labels.add('Recruit Units'); break;
      case 'bringMinion': labels.add('Bring Minion into play'); break;
      case 'moveCharacter': labels.add('Move Characters / Nazgûl'); break;
      case 'separateCompanion': case 'separateMove': labels.add('Separate Companions'); break;
      case 'retreatTo': case 'preCombatRetreat': case 'cardRetreat': labels.add('Choose Retreat Region'); break;
      case 'eaglesRefuge': labels.add('Choose Nazgûl Refuge'); break;
      case 'revealMove': labels.add('Place Revealed Fellowship'); break;
      case 'placeGandalf': labels.add('Place Gandalf the White'); break;
      case 'eventTarget': labels.add('Card Target on Map'); break;
    }
  }
  return [...labels];
}

function dieAllowsAction(a: WotrAction, view: GameState, you: Side, die: DieFace): boolean {
  const opts = dieOptions(a, view, you);
  return opts.length === 0 || opts.includes(die);
}

const CHOICE_HEADING: Record<string, string> = {
  combatCard: 'Play a Combat Card?',
  combatCardCost: 'Choose Combat Card Cost',
  combatCasualties: 'Choose Your Casualties',
  valinorCasualties: 'Return to Valinor — Absorb Losses',
  eventCasualties: 'Absorb Army Losses',
  combatContinue: 'Continue the Attack?',
  combatRetreat: 'Retreat or Stand?',
  siegeWithdraw: 'Withdraw into the Siege?',
  siegeExtend: 'Press the Assault?',
  combatKill: 'Choose Figure to Eliminate',
  heroicDeath: 'Heroic Death',
  wordsOfPower: 'Words of Power — Cancel Companion',
  whiteRider: 'The White Rider',
  balrog: 'Balrog of Moria',
  crebain: 'Flocks of Crebain',
  nazgulStrike: 'The Nazgûl Strike!',
  huntDamage: 'The Hunt Strikes!',
  huntPreventDraw: 'Prevent Hunt Tile Draw?',
  huntRedraw: 'Redraw the Hunt Tile?',
  discardCard: 'Over Hand Limit — Discard a Card',
  guideChoice: 'Choose the Fellowship Guide',
  bonusDraw: 'Palantír of Orthanc — Draw a Card?',
  guideDraw: 'Gandalf the Grey — Draw a Card?',
  sorcererDraw: 'Witch-king Sorcery — Draw a Card?',
  lureChoice: 'Lure of the Ring',
  stormcrowLoss: 'Stormcrow — Choose Unit to Eliminate',
  breakingSep: 'Breaking of the Fellowship — Separate Companion',
  removeExcess: 'Over Stacking Limit — Remove Excess Unit',
  wornDiscard: 'Worn with Sorrow and Toil',
  advanceChoice: 'Advance into the Region?',
  relieveAdvance: 'Advance into the Freed Region?',
  besiegerAdvance: 'Advance and Lay Siege?',
  advanceHoldBack: 'Keep Figures Back?',
  charMove2: 'Character Move in Progress',
  armyMove2: 'Second Army Move Available',
  recruitSecond: 'Second Muster Figure Available',
  freeCharEvent: 'The Ents Awake — Free Character Event Card?',
};

interface TabletopDevices {
  cameraId: string;
  micId: string;
  speakerId: string;
}

const DEVICES_STORAGE_KEY = 'wotr.tabletop.devices';
const DEFAULT_DEVICES: TabletopDevices = {
  cameraId: 'default',
  micId: 'default',
  speakerId: 'default',
};

function loadDeviceSettings(): TabletopDevices {
  try {
    const raw = localStorage.getItem(DEVICES_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return {
          cameraId: typeof parsed.cameraId === 'string' ? parsed.cameraId : 'default',
          micId: typeof parsed.micId === 'string' ? parsed.micId : 'default',
          speakerId: typeof parsed.speakerId === 'string' ? parsed.speakerId : 'default',
        };
      }
    }
  } catch {
    // fallback
  }
  return DEFAULT_DEVICES;
}

export interface TabletopKioskOverlayProps {
  aiSide?: Side | null;
  onResyncOpeningHand?: (turn?: number, promptId?: string) => Promise<OpeningHandResyncResult>;
  view: GameState | null;
  you: Side | null;
  yourTurn: boolean;
  gameOver: boolean;
  legalActions: WotrAction[];
  busy?: boolean;
  errorMsg?: string | null;
  onAction: (action: WotrAction) => void;
}

export function TabletopKioskOverlay({
  aiSide = null,
  onResyncOpeningHand,
  view,
  you,
  yourTurn,
  gameOver,
  legalActions,
  busy = false,
  errorMsg = null,
  onAction,
}: TabletopKioskOverlayProps) {
  const snapshot = useSyncExternalStore(subscribeTabletopBridge, getTabletopBridgeSnapshot);
  const activePrompt = useSyncExternalStore(subscribePrompts, getActivePrompt);
  const promptQueueCount = useSyncExternalStore(subscribePrompts, getPromptQueueCount);
  const isScanPromptOpen = snapshot.enabled && activePrompt?.kind === 'scan_card';

  const [mapOpen, setMapOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [debugOpen, setDebugOpen] = useState(false);
  const [error, setError] = useState('');
  const [openingStatus, setOpeningStatus] = useState('');
  const [openingHandSynced, setOpeningHandSynced] = useState(false);
  const [showOpeningIntro, setShowOpeningIntro] = useState(false);
  const [openingIntroDismissed, setOpeningIntroDismissed] = useState(false);
  const [showRoundIntro, setShowRoundIntro] = useState(false);
  const [roundIntroTurn, setRoundIntroTurn] = useState<number | null>(null);
  const [roundIntroDismissedTurn, setRoundIntroDismissedTurn] = useState<number | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [snapshotRefreshToken, setSnapshotRefreshToken] = useState(0);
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
  const previewObjectUrlsRef = useRef(new Set<string>());

  // Mode B transient states
  const [selectedDie, setSelectedDie] = useState<DieFace | null>(null);
  const [pendingDiePick, setPendingDiePick] = useState<WotrAction | null>(null);
  const [mordorHeld, setMordorHeld] = useState<WotrAction | null>(null);
  const [skipPicking, setSkipPicking] = useState(false);
  const [ringFrom, setRingFrom] = useState<DieFace | null>(null);
  const [voiceEnabled, setVoiceEnabled] = useState(true);
  const [lastHeard, setLastHeard] = useState<string | null>(null);
  const modeBVoiceRef = useRef<((transcript: string) => boolean) | null>(null);

  const resetScannerAndRefresh = useCallback(() => {
    void resetTabletopScanner().finally(() => {
      setSnapshotRefreshToken((token) => token + 1);
    });
  }, []);

  useEffect(() => {
    for (const objectUrl of previewObjectUrlsRef.current) {
      if (objectUrl !== previewUrl) {
        URL.revokeObjectURL(objectUrl);
        previewObjectUrlsRef.current.delete(objectUrl);
      }
    }
  }, [previewUrl]);

  useEffect(() => () => {
    for (const objectUrl of previewObjectUrlsRef.current) {
      URL.revokeObjectURL(objectUrl);
    }
    previewObjectUrlsRef.current.clear();
  }, []);

  useEffect(() => {
    if (!isScanPromptOpen) {
      setPreviewUrl(null);
      setPreviewError('');
      return;
    }

    const controller = new AbortController();
    let timer: number | undefined;
    let active = true;

    const pollSnapshot = async () => {
      try {
        const response = await fetch(
          `http://127.0.0.1:8766/snapshot?t=${Date.now()}`,
          { signal: controller.signal, cache: 'no-store' },
        );
        if (!response.ok && response.status !== 204) {
          throw new Error(`Camera snapshot request failed (HTTP ${response.status}).`);
        }

        setPreviewError('');
        if (response.status !== 204) {
          const blob = await response.blob();
          if (active && !controller.signal.aborted) {
            const objectUrl = URL.createObjectURL(blob);
            previewObjectUrlsRef.current.add(objectUrl);
            setPreviewUrl(objectUrl);
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setPreviewError(error instanceof Error
            ? error.message
            : 'Camera snapshot request failed.');
        }
      } finally {
        if (active && !controller.signal.aborted) {
          timer = window.setTimeout(pollSnapshot, 200);
        }
      }
    };

    void pollSnapshot();
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
      controller.abort();
    };
  }, [isScanPromptOpen, snapshotRefreshToken]);

  const [deviceSettings, setDeviceSettings] = useState<TabletopDevices>(loadDeviceSettings);
  const [availableDevices, setAvailableDevices] = useState<MediaDeviceInfo[]>([]);
  const [testingMic, setTestingMic] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micAudioCtxRef = useRef<AudioContext | null>(null);
  const micAnimFrameRef = useRef<number | null>(null);

  const updateDeviceSetting = useCallback((key: keyof TabletopDevices, value: string) => {
    setDeviceSettings((prev) => {
      const next = { ...prev, [key]: value };
      try {
        localStorage.setItem(DEVICES_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const stopMicTest = useCallback(() => {
    if (micAnimFrameRef.current !== null) {
      cancelAnimationFrame(micAnimFrameRef.current);
      micAnimFrameRef.current = null;
    }
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((track) => track.stop());
      micStreamRef.current = null;
    }
    if (micAudioCtxRef.current) {
      void micAudioCtxRef.current.close().catch(() => {});
      micAudioCtxRef.current = null;
    }
    setMicLevel(0);
    setTestingMic(false);
  }, []);

  useEffect(() => {
    if (!settingsOpen && testingMic) {
      stopMicTest();
    }
  }, [settingsOpen, testingMic, stopMicTest]);

  useEffect(() => {
    return () => {
      stopMicTest();
    };
  }, [stopMicTest]);

  const startMicTest = useCallback(async () => {
    stopMicTest();
    try {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        return;
      }
      const constraints: MediaStreamConstraints = {
        audio: deviceSettings.micId && deviceSettings.micId !== 'default'
          ? { deviceId: { exact: deviceSettings.micId } }
          : true,
      };
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      micStreamRef.current = stream;

      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      micAudioCtxRef.current = ctx;

      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);

      const dataArray = new Uint8Array(analyser.frequencyBinCount);
      setTestingMic(true);

      const tick = () => {
        analyser.getByteFrequencyData(dataArray);
        let sum = 0;
        for (let i = 0; i < dataArray.length; i++) {
          sum += dataArray[i]!;
        }
        const avg = sum / dataArray.length;
        const level = Math.min(100, Math.round((avg / 128) * 100));
        setMicLevel(level);
        micAnimFrameRef.current = requestAnimationFrame(tick);
      };
      micAnimFrameRef.current = requestAnimationFrame(tick);
    } catch (err) {
      console.warn('Microphone test failed:', err);
      stopMicTest();
    }
  }, [deviceSettings.micId, stopMicTest]);

  const toggleMicTest = useCallback(() => {
    if (testingMic) {
      stopMicTest();
    } else {
      void startMicTest();
    }
  }, [testingMic, stopMicTest, startMicTest]);

  const playTestSound = useCallback(async () => {
    try {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      if (
        deviceSettings.speakerId &&
        deviceSettings.speakerId !== 'default' &&
        typeof (ctx as unknown as { setSinkId?: (id: string) => Promise<void> }).setSinkId === 'function'
      ) {
        try {
          await (ctx as unknown as { setSinkId: (id: string) => Promise<void> }).setSinkId(deviceSettings.speakerId);
        } catch (sinkErr) {
          console.warn('Could not set speaker sinkId:', sinkErr);
        }
      }
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(587.33, ctx.currentTime);
      osc.frequency.setValueAtTime(880, ctx.currentTime + 0.1);
      gain.gain.setValueAtTime(0.2, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.35);
      setTimeout(() => {
        void ctx.close().catch(() => {});
      }, 450);
    } catch (err) {
      console.warn('Speaker test sound failed:', err);
    }
  }, [deviceSettings.speakerId]);

  const prevScanWarningRef = useRef<string | null>(null);

  useEffect(() => {
    const warning = snapshot.scanWarning;
    if (warning && warning !== prevScanWarningRef.current) {
      try {
        const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (AudioCtx) {
          const ctx = new AudioCtx();
          if (
            deviceSettings.speakerId &&
            deviceSettings.speakerId !== 'default' &&
            typeof (ctx as unknown as { setSinkId?: (id: string) => Promise<void> }).setSinkId === 'function'
          ) {
            void (ctx as unknown as { setSinkId: (id: string) => Promise<void> }).setSinkId(deviceSettings.speakerId).catch(() => {});
          }
          void ctx.resume().catch(() => {});
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(300, ctx.currentTime);
          gain.gain.setValueAtTime(0.25, ctx.currentTime);
          gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start();
          osc.stop(ctx.currentTime + 0.25);
          setTimeout(() => {
            void ctx.close().catch(() => {});
          }, 350);
        }
      } catch (err) {
        console.warn('Scan warning beep failed:', err);
      }
    }
    prevScanWarningRef.current = warning;
  }, [snapshot.scanWarning, deviceSettings.speakerId]);

  useEffect(() => {
    if (!settingsOpen) return;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return;
    let active = true;
    navigator.mediaDevices.enumerateDevices()
      .then((devs) => {
        if (active) setAvailableDevices(devs);
      })
      .catch((err) => {
        console.warn('Failed to enumerate media devices:', err);
      });
    return () => {
      active = false;
    };
  }, [settingsOpen]);

  const videoDevices = useMemo(() => availableDevices.filter((d) => d.kind === 'videoinput'), [availableDevices]);
  const audioInputDevices = useMemo(() => availableDevices.filter((d) => d.kind === 'audioinput'), [availableDevices]);
  const audioOutputDevices = useMemo(() => availableDevices.filter((d) => d.kind === 'audiooutput'), [availableDevices]);

  const handleModeBVoiceRegistration = useCallback((handler: ((transcript: string) => boolean) | null) => {
    modeBVoiceRef.current = handler;
  }, []);

  const me: Side = you ?? 'fp';
  const recoverTurnMatch = activePrompt?.kind === 'scan_card'
    ? /^recover-draw-(\d+)-/.exec(activePrompt.id)
    : null;
  const activeRecoverTurn = recoverTurnMatch ? Number(recoverTurnMatch[1]) : null;
  const isPendingRoundIntro = Boolean(
    snapshot.enabled &&
    view?.turn &&
    view.turn > 1 &&
    activeRecoverTurn === view.turn &&
    roundIntroDismissedTurn !== view.turn
  );
  const activeMidDrawPromptId = activePrompt?.kind === 'scan_card' && activePrompt.id.startsWith('mid-turn-draw-')
    ? activePrompt.id
    : null;

  const handleStartRoundDraws = useCallback(() => {
    const targetTurn = roundIntroTurn ?? (activeRecoverTurn !== null ? activeRecoverTurn : (view?.turn ?? null));
    setShowRoundIntro(false);
    if (targetTurn !== null) {
      setRoundIntroDismissedTurn(targetTurn);
    }
    if (getActivePrompt() === null && aiSide && targetTurn) {
      setOpeningStatus('');
      clearPrompts();
      setPromptQueue(buildRecoverDrawPrompts(aiSide, targetTurn));
      setWizardRunning(true);
    }
  }, [roundIntroTurn, activeRecoverTurn, view?.turn, aiSide]);

  // Drop stale die selection if no longer in pool
  const activeDie = selectedDie && view && (view.dice[me] ?? []).includes(selectedDie) ? selectedDie : null;

  const playEventActs = useMemo(() => {
    if (!view) return [];
    const ordered = inNationOrder(legalActions);
    const filtered = !activeDie ? ordered : ordered.filter((a) => dieAllowsAction(a, view, me, activeDie));
    const seen = new Set<string>();
    const out: Extract<WotrAction, { kind: 'playEvent' }>[] = [];
    for (const a of filtered) {
      if (a.kind !== 'playEvent' || seen.has(a.cardId)) continue;
      seen.add(a.cardId);
      out.push(a);
    }
    return out;
  }, [legalActions, activeDie, view, me]);

  const submitModeBAction = (action: WotrAction) => {
    if (busy) return;
    if (action.kind === 'advanceHoldBack' && !action.back) {
      setMapOpen(true);
      onAction(action);
      return;
    }
    if ((action.kind === 'advanceChoice' || action.kind === 'relieveAdvance' || action.kind === 'besiegerAdvance') && action.advance && !action.move) {
      setMapOpen(true);
      onAction(action);
      return;
    }

    const dieFree = (action.kind === 'playEvent' && view?.pendingChoice?.kind === 'freeCharEvent')
      || (action.kind === 'moveCharacter' && view?.pendingChoice?.kind === 'charMove2');
    if (!dieFree && DIE_BEARING.has(action.kind) && !(action as { die?: DieFace }).die && view && you) {
      if (activeDie) {
        onAction({ ...action, die: activeDie } as WotrAction);
        setSelectedDie(null);
        return;
      }
      const opts = dieOptions(action, view, you);
      const easy = trivialDie(opts, action.kind);
      if (easy) {
        onAction({ ...action, die: easy } as WotrAction);
        return;
      }
      if (opts.length > 1) {
        setPendingDiePick(action);
        setMapOpen(false);
        return;
      }
    }
    onAction(action);
    setSelectedDie(null);
  };

  useEffect(() => {
    if (activePrompt?.kind === 'roll_action_dice') setActionRollEntry([]);
    if (activePrompt?.kind === 'roll_combat_dice' || activePrompt?.kind === 'roll_generic_dice') {
      setCombatRollEntry('');
    }
    setError('');
  }, [activePrompt?.id, activePrompt?.kind]);

  const isVoiceActive = snapshot.enabled && voiceEnabled;

  const voice = useTabletopVoice(isVoiceActive, (transcript) => {
    setLastHeard(transcript);

    if (showRoundIntro || isPendingRoundIntro) {
      const targetTurn = roundIntroTurn ?? (activeRecoverTurn !== null ? activeRecoverTurn : (view?.turn ?? null));
      const roundCommands: { candidate: VoiceCommandCandidate; run: () => void }[] = [
        {
          candidate: { id: 'round-start', phrases: ['ok', 'continue', 'start', 'begin', 'start round draws'] },
          run: () => {
            handleStartRoundDraws();
          },
        },
        {
          candidate: { id: 'round-cancel', phrases: ['cancel'] },
          run: () => {
            setShowRoundIntro(false);
            if (targetTurn !== null) {
              setRoundIntroDismissedTurn(targetTurn);
            }
            clearPrompts();
            cancelPendingDrawSwaps();
            setWizardRunning(false);
            setRecoverWizardTurn(null);
            setMidDrawPrompt(null);
            setOpeningStatus(`Round ${targetTurn ?? ''} draw scan canceled`);
          },
        },
      ];
      const matched = matchVoiceCommand(transcript, roundCommands.map((c) => c.candidate));
      if (matched) {
        roundCommands.find((c) => c.candidate.id === matched)?.run();
      }
      return;
    }

    if (activePrompt) {
      if (activePrompt.kind === 'roll_action_dice') {
        const { faces, command } = parseActionDiceTokens(transcript);
        if (command === 'clear') {
          setActionRollEntry([]);
          return;
        }
        if (command === 'undo') {
          setActionRollEntry((prev) => prev.slice(0, -1));
          return;
        }
        if (faces.length > 0) {
          const filtered = faces.filter(
            (face) =>
              (face !== 'eye' || activePrompt.side === 'shadow') &&
              !(activePrompt.side === 'shadow' && face === 'will'),
          );
          setActionRollEntry((prev) => {
            const next = [...prev, ...filtered].slice(0, activePrompt.count);
            if (command === 'submit' && next.length === activePrompt.count) {
              queue(() => {
                applyPhysicalActionRoll(activePrompt.id, activePrompt.side, next);
                advancePrompt();
              });
            }
            return next;
          });
          return;
        }
        if (command === 'submit' && actionRollEntry.length === activePrompt.count) {
          queue(() => {
            applyPhysicalActionRoll(activePrompt.id, activePrompt.side, actionRollEntry);
            advancePrompt();
          });
        }
        return;
      }

      if (activePrompt.kind === 'roll_combat_dice') {
        const { dice, command } = parseCombatDiceTokens(transcript);
        if (command === 'clear') {
          setCombatRollEntry('');
          return;
        }
        if (command === 'undo') {
          setCombatRollEntry((prev) => {
            const parts = prev.split(',').map((p) => p.trim()).filter(Boolean);
            return parts.slice(0, -1).join(', ');
          });
          return;
        }
        if (dice.length > 0) {
          const existing = combatRollEntry
            ? combatRollEntry.split(',').map((p) => p.trim()).filter(Boolean)
            : [];
          const merged = [...existing, ...dice.map(String)].slice(0, activePrompt.count);
          const nextValue = merged.join(', ');
          setCombatRollEntry(nextValue);
          if (command === 'submit' && merged.length === activePrompt.count) {
            queue(() => {
              queueCombatRoll(activePrompt.side, activePrompt.count, merged.map(Number), [], activePrompt.id);
              advancePrompt();
            });
          }
          return;
        }
        if (command === 'submit') {
          queue(() => {
            const parsed = parseD6(combatRollEntry);
            if (parsed.length !== activePrompt.count) {
              throw new Error(`Enter exactly ${activePrompt.count} die results.`);
            }
            queueCombatRoll(activePrompt.side, activePrompt.count, parsed, [], activePrompt.id);
            advancePrompt();
          });
        }
        return;
      }

      if (activePrompt.kind === 'ai_played_slot') {
        const aiSlotCommands: { candidate: VoiceCommandCandidate; run: () => void }[] = [
          {
            candidate: { id: 'ai-matches', phrases: ['matches', 'yes', 'correct'] },
            run: () => {
              consumeAiHandSlot(activePrompt.cardId);
              advancePrompt();
              refreshTabletopBridgeSnapshot();
            },
          },
          {
            candidate: { id: 'ai-wrong', phrases: ['wrong', 'wrong card', 'fix'] },
            run: () => {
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
            },
          },
        ];
        const matched = matchVoiceCommand(transcript, aiSlotCommands.map((c) => c.candidate));
        if (matched) {
          aiSlotCommands.find((c) => c.candidate.id === matched)?.run();
        }
        return;
      }

      if (activePrompt.kind === 'scan_card') {
        const scanCommands: { candidate: VoiceCommandCandidate; run: () => void }[] = [
          {
            candidate: { id: 'scan-reset', phrases: ['reset', 'reset cam', 'reset camera'] },
            run: () => {
              resetScannerAndRefresh();
            },
          },
          {
            candidate: { id: 'scan-cancel', phrases: ['cancel'] },
            run: () => {
              clearPrompts();
              cancelPendingDrawSwaps();
              setWizardRunning(false);
              setRecoverWizardTurn(null);
              setMidDrawPrompt(null);
              setOpeningStatus(
                activePrompt.id.startsWith('mid-turn-draw-')
                  ? 'Draw scan canceled'
                  : 'Opening hand wizard canceled',
              );
            },
          },
        ];
        if (snapshot.scanWarning) {
          scanCommands.push({
            candidate: { id: 'scan-dismiss-warning', phrases: ['ok', 'dismiss'] },
            run: () => {
              dismissScanWarning();
            },
          });
        }
        const matched = matchVoiceCommand(transcript, scanCommands.map((c) => c.candidate));
        if (matched) {
          scanCommands.find((c) => c.candidate.id === matched)?.run();
        }
        return;
      }

      return;
    }

    let matchedCommand = false;

    if (showOpeningIntro) {
      const introCommands: { candidate: VoiceCommandCandidate; run: () => void }[] = [
        {
          candidate: { id: 'intro-start', phrases: ['start', 'begin'] },
          run: () => {
            setShowOpeningIntro(false);
            setOpeningIntroDismissed(true);
            if (aiSide) {
              setOpeningStatus('');
              clearPrompts();
              setPromptQueue(buildOpeningHandPrompts(aiSide));
              setWizardRunning(true);
            }
          },
        },
        {
          candidate: { id: 'intro-cancel', phrases: ['cancel'] },
          run: () => {
            setShowOpeningIntro(false);
            setOpeningIntroDismissed(true);
            setOpeningStatus('Opening hand wizard canceled');
          },
        },
      ];
      const matched = matchVoiceCommand(transcript, introCommands.map((c) => c.candidate));
      if (matched) {
        introCommands.find((c) => c.candidate.id === matched)?.run();
        return;
      }
    } else {
      if (view && yourTurn && !gameOver) {
        const topBarCommands: { candidate: VoiceCommandCandidate; run: () => void }[] = [];
        if (!mapOpen) {
          topBarCommands.push({
            candidate: { id: 'topbar-open-map', phrases: ['open map', 'map'] },
            run: () => setMapOpen(true),
          });
        } else {
          topBarCommands.push({
            candidate: { id: 'topbar-show-controls', phrases: ['show controls', 'close map', 'back'] },
            run: () => setMapOpen(false),
          });
        }
        const matched = matchVoiceCommand(transcript, topBarCommands.map((c) => c.candidate));
        if (matched) {
          topBarCommands.find((c) => c.candidate.id === matched)?.run();
          return;
        }
      }

      if (!mapOpen && modeBVoiceRef.current) {
        matchedCommand = modeBVoiceRef.current(transcript);
      } else if (mapOpen && view && yourTurn && !gameOver && !view.pendingChoice && view.phase === 'actionResolution' && playEventActs.length > 0) {
        const eventCards = playEventActs.map((a) => ({
          id: a.cardId,
          name: EVENT_BY_ID[a.cardId]?.name ?? cardName(a.cardId),
        }));
        const cardCandidates = buildCardVoiceCandidates(eventCards, 'play');
        const matchedCardId = matchVoiceCommand(transcript, cardCandidates);
        if (matchedCardId) {
          const act = playEventActs.find((a) => a.cardId === matchedCardId);
          if (act) {
            submitModeBAction(act);
            matchedCommand = true;
          }
        }
      }
    }

    if (!matchedCommand) {
      const normalized = normalizeVoiceText(transcript);
      if (VOICE_CONFIRM_PHRASES.has(normalized)) {
        window.dispatchEvent(new CustomEvent('wotr-voice-confirm', { detail: { transcript } }));
      }
    }
  });

  useEffect(() => {
    if (!isScanPromptOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
        return;
      }
      if (event.key.toLowerCase() === 'r') {
        event.preventDefault();
        resetScannerAndRefresh();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isScanPromptOpen, resetScannerAndRefresh]);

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

  useEffect(() => {
    if (!snapshot.enabled || !aiSide || !onResyncOpeningHand || openingHandSynced || wizardRunning || activePrompt !== null) return;
    if (view?.turn !== 1) return;
    if (openingIntroDismissed || showOpeningIntro) return;
    setShowOpeningIntro(true);
  }, [snapshot.enabled, aiSide, onResyncOpeningHand, openingHandSynced, wizardRunning, activePrompt, view?.turn, openingIntroDismissed, showOpeningIntro]);

  useEffect(() => {
    if (!snapshot.enabled || !view?.turn || view.turn <= 1) return;
    if (activeRecoverTurn !== view.turn) return;
    if (roundIntroDismissedTurn === view.turn || showRoundIntro) return;
    setShowRoundIntro(true);
    setRoundIntroTurn(view.turn);
  }, [snapshot.enabled, view?.turn, activeRecoverTurn, roundIntroDismissedTurn, showRoundIntro]);

  // Reset Mode B transient states when turn/phase/choice changes
  const prevStateSig = useRef<string>('');
  const pendingKind = view?.pendingChoice?.kind ?? '';
  const stateSig = `${yourTurn}:${view?.phase ?? ''}:${pendingKind}:${view?.pendingCombat?.round ?? ''}`;
  useEffect(() => {
    setPendingDiePick(null);
    setMordorHeld(null);
    setSkipPicking(false);
    setRingFrom(null);
    if (!yourTurn) {
      setMapOpen(false);
      setSelectedDie(null);
    } else if (prevStateSig.current !== stateSig) {
      if (pendingKind && SIMPLE_PENDING_KINDS.has(pendingKind)) {
        setMapOpen(false);
      } else if (
        (view?.phase === 'fellowship' || view?.phase === 'huntAllocation')
        && (!pendingKind || !SPATIAL_PENDING_KINDS.has(pendingKind))
      ) {
        setMapOpen(false);
      }
    }
    prevStateSig.current = stateSig;
  }, [stateSig, yourTurn, pendingKind, view?.phase]);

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

  const aiHandSlotsLabel = getAiHandSlotCount() === 0
    ? 'empty'
    : Array.from({ length: getAiHandSlotCount() }, (_, slotIndex) => `[${slotIndex + 1}]`).join(' ');
  const bridgeDot = snapshot.enabled ? (snapshot.connected ? '#72c879' : '#d49b4c') : '#827d73';

  const inputStyle: React.CSSProperties = {
    width: '100%',
    boxSizing: 'border-box',
    background: '#100e0b',
    color: '#eee',
    border: '1px solid #5a4a2a',
    borderRadius: 6,
    padding: '6px 8px',
    fontSize: 12,
  };
  const buttonStyle: React.CSSProperties = {
    background: '#3a3326',
    color: '#f0e9d8',
    border: '1px solid #5a4a2a',
    borderRadius: 6,
    padding: '7px 12px',
    cursor: 'pointer',
    fontSize: 13,
    fontWeight: 600,
  };
  const primaryButtonStyle: React.CSSProperties = {
    ...buttonStyle,
    background: '#4a3a1a',
    color: '#ffe08a',
    border: '1px solid #c9a24a',
  };
  const mapButtonStyle: React.CSSProperties = {
    ...buttonStyle,
    background: '#233a28',
    color: '#d8f5d0',
    border: '1px solid #5e9654',
  };

  // 4. Tabletop Mode OFF: render only a compact corner toggle pill.
  if (!snapshot.enabled) {
    return (
      <button
        type="button"
        aria-label="Enable Tabletop Mode"
        title="Enable Tabletop Mode"
        onClick={() => setTabletopModeEnabled(true, aiSide)}
        style={{
          position: 'fixed',
          bottom: 16,
          left: 16,
          zIndex: 150,
          display: 'flex',
          alignItems: 'center',
          gap: 7,
          background: '#1c1710ee',
          color: '#f0e9d8',
          border: '1px solid #5a4a2a',
          borderRadius: 999,
          padding: '7px 12px',
          cursor: 'pointer',
          font: '600 12px system-ui',
          boxShadow: '0 4px 18px #0009',
        }}
      >
        <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: '50%', background: '#827d73' }} />
        <span>Tabletop</span>
      </button>
    );
  }

  // Opening Hand Intro Confirmation
  if (showOpeningIntro) {
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Tabletop Truth Gate"
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 150,
          background: '#0d0a07',
          color: '#f0e9d8',
          fontFamily: 'system-ui',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 20,
          overflowY: 'auto',
        }}
      >
        <div style={{
          position: 'fixed',
          top: 12,
          right: 16,
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          fontSize: 12,
          color: '#cbbf9a',
        }}>
          {lastHeard && (
            <span style={{ fontSize: 11, color: '#cbbf9a', opacity: 0.85, maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`Heard: ${lastHeard}`}>
              "{lastHeard}"
            </span>
          )}
          <button
            type="button"
            onClick={() => setVoiceEnabled((v) => !v)}
            style={{ ...buttonStyle, padding: '4px 9px', fontSize: 11 }}
          >
            {voiceEnabled ? '🎤 Voice On' : '🔇 Voice Off'}
          </button>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: '50%', background: bridgeDot }} />
            Bridge {snapshot.connected ? 'connected' : 'disconnected'}
          </span>
          <button
            type="button"
            onClick={() => setTabletopModeEnabled(false, aiSide)}
            style={{ ...buttonStyle, padding: '4px 9px', fontSize: 11, opacity: 0.8 }}
          >
            Exit Tabletop
          </button>
        </div>

        <div style={{
          width: '100%',
          maxWidth: 540,
          background: '#1c1710',
          border: '2px solid #90753c',
          borderRadius: 14,
          padding: 22,
          boxShadow: '0 16px 48px #000c',
        }}>
          <div style={{ fontSize: 18, fontWeight: 700, color: '#ffe4a8', marginBottom: 10 }}>
            New Game — Turn 1
          </div>
          <div style={{ fontSize: 14, color: '#cbbf9a', marginBottom: 16, lineHeight: 1.4 }}>
            Ready to draw and scan the opening Event cards.
          </div>
          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
            <button
              type="button"
              onClick={() => {
                setShowOpeningIntro(false);
                setOpeningIntroDismissed(true);
                setOpeningStatus('Opening hand wizard canceled');
              }}
              style={buttonStyle}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                setShowOpeningIntro(false);
                setOpeningIntroDismissed(true);
                if (aiSide) {
                  setOpeningStatus('');
                  clearPrompts();
                  setPromptQueue(buildOpeningHandPrompts(aiSide));
                  setWizardRunning(true);
                }
              }}
              style={primaryButtonStyle}
            >
              Start
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Next Round Intro Confirmation
  if (showRoundIntro || isPendingRoundIntro) {
    const displayRoundTurn = roundIntroTurn ?? (activeRecoverTurn !== null ? activeRecoverTurn : (view?.turn ?? 2));
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Tabletop Truth Gate"
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 150,
          background: '#0d0a07',
          color: '#f0e9d8',
          fontFamily: 'system-ui',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 20,
          overflowY: 'auto',
        }}
      >
        <div style={{
          position: 'fixed',
          top: 12,
          right: 16,
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          fontSize: 12,
          color: '#cbbf9a',
        }}>
          {lastHeard && (
            <span style={{ fontSize: 11, color: '#cbbf9a', opacity: 0.85, maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`Heard: ${lastHeard}`}>
              "{lastHeard}"
            </span>
          )}
          <button
            type="button"
            onClick={() => setVoiceEnabled((v) => !v)}
            style={{ ...buttonStyle, padding: '4px 9px', fontSize: 11 }}
          >
            {voiceEnabled ? '🎤 Voice On' : '🔇 Voice Off'}
          </button>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: '50%', background: bridgeDot }} />
            Bridge {snapshot.connected ? 'connected' : 'disconnected'}
          </span>
          <button
            type="button"
            onClick={() => setTabletopModeEnabled(false, aiSide)}
            style={{ ...buttonStyle, padding: '4px 9px', fontSize: 11, opacity: 0.8 }}
          >
            Exit Tabletop
          </button>
        </div>

        <div style={{
          width: '100%',
          maxWidth: 540,
          background: '#1c1710',
          border: '2px solid #90753c',
          borderRadius: 14,
          padding: 22,
          boxShadow: '0 16px 48px #000c',
        }}>
          <div style={{ fontSize: 18, fontWeight: 700, color: '#ffe4a8', marginBottom: 10 }}>
            Round {displayRoundTurn}
          </div>
          <div style={{ fontSize: 14, color: '#cbbf9a', marginBottom: 16, lineHeight: 1.4 }}>
            Ready to draw and scan Event cards for Round {displayRoundTurn}.
          </div>
          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
            <button
              type="button"
              onClick={() => {
                setShowRoundIntro(false);
                setRoundIntroDismissedTurn(displayRoundTurn);
                clearPrompts();
                cancelPendingDrawSwaps();
                setWizardRunning(false);
                setRecoverWizardTurn(null);
                setMidDrawPrompt(null);
                setOpeningStatus(`Round ${displayRoundTurn} draw scan canceled`);
              }}
              style={buttonStyle}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleStartRoundDraws}
              style={primaryButtonStyle}
            >
              Start Round Draws
            </button>
          </div>
        </div>
      </div>
    );
  }

  // 1. Full-Screen Opaque Overlay when activePrompt !== null (Truth Gate)
  if (activePrompt !== null) {
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Tabletop Truth Gate"
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 150,
          background: '#0d0a07',
          color: '#f0e9d8',
          fontFamily: 'system-ui',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 20,
          overflowY: 'auto',
        }}
      >
        <div style={{
          position: 'fixed',
          top: 12,
          right: 16,
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          fontSize: 12,
          color: '#cbbf9a',
        }}>
          {lastHeard && (
            <span style={{ fontSize: 11, color: '#cbbf9a', opacity: 0.85, maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`Heard: ${lastHeard}`}>
              "{lastHeard}"
            </span>
          )}
          <button
            type="button"
            onClick={() => setVoiceEnabled((v) => !v)}
            style={{ ...buttonStyle, padding: '4px 9px', fontSize: 11 }}
          >
            {voiceEnabled ? '🎤 Voice On' : '🔇 Voice Off'}
          </button>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: '50%', background: bridgeDot }} />
            Bridge {snapshot.connected ? 'connected' : 'disconnected'}
          </span>
          <button
            type="button"
            onClick={() => setTabletopModeEnabled(false, aiSide)}
            style={{ ...buttonStyle, padding: '4px 9px', fontSize: 11, opacity: 0.8 }}
          >
            Exit Tabletop
          </button>
        </div>

        <div style={{
          width: '100%',
          maxWidth: activePrompt.kind === 'scan_card' ? 620 : 540,
          background: '#1c1710',
          border: '2px solid #90753c',
          borderRadius: 14,
          padding: 22,
          boxShadow: '0 16px 48px #000c',
        }}>
          {activePrompt.kind === 'ai_played_slot' && (
            <div role="alert">
              <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, color: '#e6b85a', marginBottom: 6 }}>
                AI Hand Slot Confirmation
                {promptQueueCount > 0 ? ` · +${promptQueueCount} more queued` : ''}
              </div>
              <div style={{ fontSize: 18, fontWeight: 800, color: '#ffe4a8', marginBottom: 14, lineHeight: 1.35 }}>
                {activePrompt.label}
              </div>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={() => {
                    consumeAiHandSlot(activePrompt.cardId);
                    advancePrompt();
                    refreshTabletopBridgeSnapshot();
                  }}
                  style={{ ...primaryButtonStyle, flex: 1, padding: '11px 16px', fontSize: 14 }}
                >
                  Matches
                </button>
                <button
                  type="button"
                  onClick={() => {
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
                  }}
                  style={{ ...buttonStyle, flex: 1, padding: '11px 16px', fontSize: 14, borderColor: '#a84d40', color: '#ffd1c8', background: '#4a231c' }}
                >
                  Wrong Card — Fix
                </button>
              </div>
            </div>
          )}

          {activePrompt.kind === 'scan_card' && (
            <div role="status">
              <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, color: '#e6b85a', marginBottom: 6 }}>
                {activePrompt.step ? `Step ${activePrompt.step}` : 'Card Scan'}
                {promptQueueCount > 0 ? ` · +${promptQueueCount} more queued` : ''}
              </div>
              <div style={{ fontSize: 18, fontWeight: 700, color: '#ffe4a8', marginBottom: 12 }}>
                {activePrompt.label}
              </div>
              <div style={{
                display: 'flex',
                gap: 14,
                alignItems: 'stretch',
              }}>
                <div style={{
                  flex: '1 1 0',
                  minWidth: 0,
                  minHeight: 240,
                  border: '1px solid #5a4a2a',
                  borderRadius: 8,
                  background: '#000',
                  overflow: 'hidden',
                  display: 'grid',
                  placeItems: 'center',
                }}>
                  <img
                    src={previewUrl ?? undefined}
                    alt="Card scanner feed"
                    style={{ display: previewUrl ? 'block' : 'none', width: '100%', height: '100%', maxHeight: 280, objectFit: 'contain' }}
                  />
                  {!previewUrl && (
                    <div role="status" aria-live="polite" style={{ minHeight: 240, display: 'grid', placeItems: 'center', color: '#cbbf9a', fontSize: 14, padding: 12, textAlign: 'center' }}>
                      {previewError || 'Waiting for camera…'}
                    </div>
                  )}
                </div>
                <ScanCardBackPreview
                  side={activePrompt.side}
                  deck={activePrompt.deck}
                />
              </div>
              {previewUrl && previewError && (
                <div role="status" aria-live="polite" style={{ marginTop: 6, color: '#cbbf9a', fontSize: 12 }}>
                  {previewError}
                </div>
              )}
              {snapshot.scanWarning && (
                <div role="alert" style={{
                  marginTop: 10,
                  padding: '10px 12px',
                  background: '#3d1917',
                  border: '1px solid #d96b62',
                  borderRadius: 6,
                  color: '#ffd4d0',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}>
                  <span>{snapshot.scanWarning}</span>
                  <button
                    onClick={dismissScanWarning}
                    style={{
                      background: '#7a2b25',
                      color: '#fff',
                      border: '1px solid #d96b62',
                      borderRadius: 4,
                      padding: '4px 12px',
                      cursor: 'pointer',
                      fontWeight: 600,
                      flexShrink: 0,
                    }}
                  >
                    OK
                  </button>
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 14, gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={resetScannerAndRefresh}
                  style={buttonStyle}
                >
                  Reset Cam (R)
                </button>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    onClick={() => {
                      const isMidDraw = activePrompt.id.startsWith('mid-turn-draw-');
                      const isRecoverDraw = /^recover-draw-(\d+)-/.test(activePrompt.id);
                      const isOpening = !isMidDraw && !isRecoverDraw && view?.turn === 1;
                      clearPrompts();
                      cancelPendingDrawSwaps();
                      setWizardRunning(false);
                      setRecoverWizardTurn(null);
                      setMidDrawPrompt(null);
                      if (isOpening) {
                        setShowOpeningIntro(true);
                        setOpeningIntroDismissed(false);
                      } else if (isRecoverDraw) {
                        setShowRoundIntro(true);
                        setRoundIntroTurn(activeRecoverTurn ?? view?.turn ?? null);
                      } else {
                        setOpeningStatus('Returned from draw scan');
                      }
                    }}
                    style={buttonStyle}
                  >
                    Go Back
                  </button>
                  {activePrompt.side !== aiSide && (
                    <button
                      type="button"
                      onClick={() => {
                        clearPrompts();
                        cancelPendingDrawSwaps();
                        setWizardRunning(false);
                        setRecoverWizardTurn(null);
                        setMidDrawPrompt(null);
                        setOpeningStatus('Used digital draw');
                      }}
                      style={buttonStyle}
                    >
                      Use Digital Draw
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {activePrompt.kind === 'roll_action_dice' && (
            <div role="status">
              <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, color: '#e6b85a', marginBottom: 6 }}>
                Physical Action Dice
                {promptQueueCount > 0 ? ` · +${promptQueueCount} more queued` : ''}
              </div>
              <div style={{ fontSize: 18, fontWeight: 700, color: '#ffe4a8', marginBottom: 10 }}>
                {activePrompt.label}
                {voice.supported && (
                <div style={{ fontSize: 11, color: voice.listening ? '#8c8' : '#cbbf9a', marginBottom: 8 }}>
                  {voice.listening ? '🎤 Listening…' : 'Mic idle'}
                  {voice.lastTranscript ? ` · Heard: "${voice.lastTranscript}"` : ''}
                  {voice.error ? ` · Mic error: ${voice.error}` : ''}
                </div>
                )}
              </div>
              <div style={{
                padding: '10px 12px',
                background: '#14110b',
                border: '1px solid #403522',
                borderRadius: 8,
                marginBottom: 12,
                minHeight: 38,
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 6,
              }}>
                <span style={{ fontSize: 12, color: '#cbbf9a', marginRight: 4 }}>
                  Results ({actionRollEntry.length}/{activePrompt.count}):
                </span>
                {actionRollEntry.length === 0
                  ? <span style={{ color: '#776', fontStyle: 'italic', fontSize: 12 }}>Select faces below…</span>
                  : actionRollEntry.map((face, idx) => <DieTag key={`${face}-${idx}`} face={face} />)}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 14 }}>
                {ACTION_FACES.filter((face) => face !== 'eye' || activePrompt.side === 'shadow').map((face) => {
                  const disabled = actionRollEntry.length >= activePrompt.count
                    || (activePrompt.side === 'shadow' && face === 'will');
                  const faceInfo = FACE[face] ?? { label: face, bg: '#555' };
                  return (
                    <button
                      type="button"
                      key={face}
                      disabled={disabled}
                      onClick={() => setActionRollEntry((faces) => [...faces, face])}
                      style={{
                        ...buttonStyle,
                        background: faceInfo.bg,
                        color: '#fff',
                        border: '1px solid #ffffff33',
                        opacity: disabled ? 0.4 : 1,
                        cursor: disabled ? 'default' : 'pointer',
                      }}
                    >
                      {faceName(face)}
                    </button>
                  );
                })}
              </div>
              {error && <div role="alert" style={{ marginBottom: 10, color: '#ff9b9b', fontSize: 13 }}>{error}</div>}
              <div style={{ display: 'flex', gap: 8, justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    disabled={actionRollEntry.length === 0}
                    onClick={() => setActionRollEntry((faces) => faces.slice(0, -1))}
                    style={{ ...buttonStyle, opacity: actionRollEntry.length === 0 ? 0.5 : 1 }}
                  >
                    Undo
                  </button>
                  <button
                    type="button"
                    disabled={actionRollEntry.length === 0}
                    onClick={() => setActionRollEntry([])}
                    style={{ ...buttonStyle, opacity: actionRollEntry.length === 0 ? 0.5 : 1 }}
                  >
                    Clear
                  </button>
                </div>
                <button
                  type="button"
                  disabled={actionRollEntry.length !== activePrompt.count}
                  onClick={() => queue(() => {
                    applyPhysicalActionRoll(activePrompt.id, activePrompt.side, actionRollEntry);
                    advancePrompt();
                  })}
                  style={{ ...primaryButtonStyle, opacity: actionRollEntry.length === activePrompt.count ? 1 : 0.45 }}
                >
                  Submit
                </button>
              </div>
            </div>
          )}

          {activePrompt.kind === 'roll_combat_dice' && (
            <div role="status">
              <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, color: '#e6b85a', marginBottom: 6 }}>
                Physical Combat Dice
                {promptQueueCount > 0 ? ` · +${promptQueueCount} more queued` : ''}
              </div>
              <div style={{ fontSize: 18, fontWeight: 700, color: '#ffe4a8', marginBottom: 10 }}>
                {activePrompt.label}
                {voice.supported && (
                <div style={{ fontSize: 11, color: voice.listening ? '#8c8' : '#cbbf9a', marginBottom: 8 }}>
                  {voice.listening ? '🎤 Listening…' : 'Mic idle'}
                  {voice.lastTranscript ? ` · Heard: "${voice.lastTranscript}"` : ''}
                  {voice.error ? ` · Mic error: ${voice.error}` : ''}
                </div>
                )}
              </div>
              <input
                autoFocus
                aria-label="Physical combat die results"
                value={combatRollEntry}
                onChange={(event) => setCombatRollEntry(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter') return;
                  queue(() => {
                    const dice = parseD6(combatRollEntry);
                    if (dice.length !== activePrompt.count) throw new Error(`Enter exactly ${activePrompt.count} die results.`);
                    queueCombatRoll(activePrompt.side, activePrompt.count, dice, [], activePrompt.id);
                    advancePrompt();
                  });
                }}
                placeholder="Enter comma-separated d6 results (e.g. 1, 4, 6)"
                style={{ ...inputStyle, fontSize: 15, padding: '10px 12px' }}
              />
              {error && <div role="alert" style={{ marginTop: 8, color: '#ff9b9b', fontSize: 13 }}>{error}</div>}
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
                <button
                  type="button"
                  onClick={() => queue(() => {
                    const dice = parseD6(combatRollEntry);
                    if (dice.length !== activePrompt.count) throw new Error(`Enter exactly ${activePrompt.count} die results.`);
                    queueCombatRoll(activePrompt.side, activePrompt.count, dice, [], activePrompt.id);
                    advancePrompt();
                  })}
                  style={primaryButtonStyle}
                >
                  Submit
                </button>
              </div>
            </div>
          )}
          {activePrompt.kind === 'roll_generic_dice' && (
            <div role="status">
              <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, color: '#e6b85a', marginBottom: 6 }}>
                {activePrompt.event === 'combatCardDice' ? 'Combat Card Dice' : 'Event Card Dice'}
                {promptQueueCount > 0 ? ` · +${promptQueueCount} more queued` : ''}
              </div>
              <div style={{ fontSize: 18, fontWeight: 700, color: '#ffe4a8', marginBottom: 10 }}>
                {activePrompt.label}
              </div>
              <input
                autoFocus
                aria-label="Physical die results"
                value={combatRollEntry}
                onChange={(event) => setCombatRollEntry(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter') return;
                  queue(() => {
                    const dice = parseD6(combatRollEntry);
                    if (dice.length !== activePrompt.count) {
                      throw new Error(`Enter exactly ${activePrompt.count} die results.`);
                    }
                    queueRngDice(dice, activePrompt.id);
                    advancePrompt();
                  });
                }}
                placeholder={`Enter ${activePrompt.count} comma-separated d6 result${activePrompt.count === 1 ? '' : 's'} (e.g. 1, 4, 6)`}
                style={{ ...inputStyle, fontSize: 15, padding: '10px 12px' }}
              />
              {error && <div role="alert" style={{ marginTop: 8, color: '#ff9b9b', fontSize: 13 }}>{error}</div>}
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
                <button
                  type="button"
                  onClick={() => queue(() => {
                    const dice = parseD6(combatRollEntry);
                    if (dice.length !== activePrompt.count) {
                      throw new Error(`Enter exactly ${activePrompt.count} die results.`);
                    }
                    queueRngDice(dice, activePrompt.id);
                    advancePrompt();
                  })}
                  style={primaryButtonStyle}
                >
                  Submit
                </button>
              </div>
            </div>
          )}
          {activePrompt.kind === 'pick_random' && (
            <div role="status">
              <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, color: '#e6b85a', marginBottom: 6 }}>
                {activePrompt.event === 'randomCompanion' ? 'Physical Companion Draw' : 'Physical Random Card Discard'}
                {promptQueueCount > 0 ? ` · +${promptQueueCount} more queued` : ''}
              </div>
              <div style={{ fontSize: 18, fontWeight: 700, color: '#ffe4a8', marginBottom: 14, lineHeight: 1.35 }}>
                {activePrompt.label}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {activePrompt.options.map((option) => {
                  const displayLabel = activePrompt.event === 'randomCompanion'
                    ? charName(option)
                    : (EVENT_BY_ID[option]?.name ?? cardName(option));
                  return (
                    <button
                      key={option}
                      type="button"
                      onClick={() => queue(() => {
                        queueRngPick(option, activePrompt.id);
                        advancePrompt();
                      })}
                      style={{ ...primaryButtonStyle, padding: '10px 14px', fontSize: 14 }}
                    >
                      {displayLabel}
                    </button>
                  );
                })}
              </div>
              {error && <div role="alert" style={{ marginTop: 8, color: '#ff9b9b', fontSize: 13 }}>{error}</div>}
            </div>
          )}          
        </div>
      </div>
    );
  }

  // Categorize legal actions for Mode B when activePrompt === null
  const showModeBOverlay = Boolean(view && yourTurn && !gameOver && !mapOpen);

  return (
    <>
      {/* 2. Minimal Top Bar when activePrompt === null */}
      <header style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        zIndex: 155,
        minHeight: 44,
        background: '#18130ce8',
        borderBottom: '1px solid #5a4a2a',
        color: '#f0e9d8',
        fontFamily: 'system-ui',
        fontSize: 12,
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 12,
        padding: '6px 14px',
        boxShadow: '0 4px 16px #0009',
      }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontWeight: 600 }}>
          <input
            type="checkbox"
            checked={snapshot.enabled}
            onChange={(event) => setTabletopModeEnabled(event.currentTarget.checked, aiSide)}
          />
          Enable Tabletop Mode
        </label>

        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: snapshot.connected ? '#8c8' : '#d89b5a' }}>
          <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: '50%', background: bridgeDot }} />
          Bridge {snapshot.connected ? 'connected' : 'disconnected'}
        </span>

        <span style={{ color: '#cbbf9a' }}>
          AI Hand (L→R): <b style={{ color: '#ffe4a8' }}>{aiHandSlotsLabel}</b>
        </span>

        {view && (
          <span style={{ color: '#a89f87', fontSize: 11 }}>
            Turn {view.turn} · {phaseLabel(view.phase)} · {gameOver ? 'Game Over' : yourTurn ? 'Your Turn' : 'Waiting…'}
          </span>
        )}

        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8 }}>
          {lastHeard && (
            <span style={{ fontSize: 11, color: '#cbbf9a', opacity: 0.85, maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`Heard: ${lastHeard}`}>
              "{lastHeard}"
            </span>
          )}
          <button
            type="button"
            onClick={() => setVoiceEnabled((v) => !v)}
            style={{ ...buttonStyle, padding: '4px 9px', fontSize: 11 }}
          >
            {voiceEnabled ? '🎤 Voice On' : '🔇 Voice Off'}
          </button>
          {snapshot.scanWarning && (
            <span role="alert" style={{ color: '#ff9b9b', fontSize: 11 }}>{snapshot.scanWarning}</span>
          )}
          {openingStatus && (
            <span role="status" style={{ color: '#cbbf9a', fontSize: 11 }}>{openingStatus}</span>
          )}
          {view && yourTurn && !gameOver && (
            <button
              type="button"
              onClick={() => setMapOpen((open) => !open)}
              style={mapOpen ? primaryButtonStyle : mapButtonStyle}
            >
              {mapOpen ? 'Show Controls' : 'Open Map'}
            </button>
          )}
          <button
            type="button"
            aria-label="Tabletop Settings"
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen((open) => !open)}
            style={{ ...buttonStyle, padding: '5px 10px' }}
          >
            ⚙
          </button>
        </div>
      </header>

      {/* Settings Drawer */}
      {settingsOpen && (
        <div
          role="dialog"
          aria-label="Tabletop Settings"
          style={{
            position: 'fixed',
            top: 48,
            right: 12,
            zIndex: 160,
            width: 340,
            maxWidth: 'calc(100vw - 24px)',
            maxHeight: '80vh',
            overflowY: 'auto',
            background: '#1c1710',
            border: '1px solid #5a4a2a',
            borderRadius: 10,
            padding: 14,
            color: '#eee',
            fontFamily: 'system-ui',
            fontSize: 12,
            boxShadow: '0 10px 36px #000c',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
            <strong style={{ color: '#e6b85a', fontSize: 13 }}>Tabletop Settings</strong>
            <button type="button" onClick={() => setSettingsOpen(false)} style={{ ...buttonStyle, padding: '2px 8px', fontSize: 11 }}>
              Close
            </button>
          </div>

          <div style={{ marginBottom: 10 }}>
            <div style={{ color: '#cbbf9a', fontWeight: 600, marginBottom: 6 }}>Physical dice</div>
            {([
              ['actionDice', 'Action Dice'],
              ['combatDice', 'Combat Dice'],
            ] as const).map(([kind, label]) => (
              <div key={kind} style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 5 }}>
                <span style={{ width: 92, color: '#cbbf9a' }}>{label}</span>
                {(['human', 'ai'] as const).map((player) => (
                  <label key={player} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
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
          </div>

          <div style={{ borderTop: '1px solid #403522', paddingTop: 10, marginBottom: 10 }}>
            <div style={{ color: '#cbbf9a', fontWeight: 600, marginBottom: 8 }}>Devices (Camera & Audio)</div>

            {/* Camera */}
            <div style={{ marginBottom: 10 }}>
              <label style={{ display: 'block', color: '#cbbf9a', fontSize: 11, marginBottom: 3 }}>Camera</label>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <select
                  aria-label="Camera device"
                  value={deviceSettings.cameraId}
                  onChange={(event) => updateDeviceSetting('cameraId', event.currentTarget.value)}
                  style={inputStyle}
                >
                  <option value="default">System/Windows Default</option>
                  {deviceSettings.cameraId !== 'default' && !videoDevices.some((d) => d.deviceId === deviceSettings.cameraId) && (
                    <option value={deviceSettings.cameraId}>Selected device (unavailable)</option>
                  )}
                  {videoDevices
                    .filter((d) => d.deviceId && d.deviceId !== 'default')
                    .map((d, i) => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {d.label || `Camera ${i + 1}`}
                      </option>
                    ))}
                </select>
                <button
                  type="button"
                  onClick={resetScannerAndRefresh}
                  style={{ ...buttonStyle, padding: '5px 8px', fontSize: 11, whiteSpace: 'nowrap' }}
                >
                  Reset Cam
                </button>
              </div>
            </div>

            {/* Microphone */}
            <div style={{ marginBottom: 10 }}>
              <label style={{ display: 'block', color: '#cbbf9a', fontSize: 11, marginBottom: 3 }}>Microphone</label>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <select
                  aria-label="Microphone device"
                  value={deviceSettings.micId}
                  onChange={(event) => {
                    if (testingMic) stopMicTest();
                    updateDeviceSetting('micId', event.currentTarget.value);
                  }}
                  style={inputStyle}
                >
                  <option value="default">System/Windows Default</option>
                  {deviceSettings.micId !== 'default' && !audioInputDevices.some((d) => d.deviceId === deviceSettings.micId) && (
                    <option value={deviceSettings.micId}>Selected device (unavailable)</option>
                  )}
                  {audioInputDevices
                    .filter((d) => d.deviceId && d.deviceId !== 'default')
                    .map((d, i) => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {d.label || `Microphone ${i + 1}`}
                      </option>
                    ))}
                </select>
                <button
                  type="button"
                  onClick={toggleMicTest}
                  style={{
                    ...buttonStyle,
                    padding: '5px 8px',
                    fontSize: 11,
                    whiteSpace: 'nowrap',
                    background: testingMic ? '#5a2318' : buttonStyle.background,
                    color: testingMic ? '#ffd0c0' : buttonStyle.color,
                    border: testingMic ? '1px solid #a84d40' : buttonStyle.border,
                  }}
                >
                  {testingMic ? 'Stop Test' : 'Test Mic'}
                </button>
              </div>
              <div style={{ color: '#a89f87', fontSize: 11, marginTop: 4, lineHeight: 1.3 }}>
                Browser SpeechRecognition uses the Windows/browser default microphone.
              </div>
              {testingMic && (
                <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: 11, color: '#cbbf9a' }}>Level:</span>
                  <div style={{ flex: 1, height: 8, background: '#100e0b', borderRadius: 4, overflow: 'hidden', border: '1px solid #5a4a2a' }}>
                    <div
                      style={{
                        width: `${micLevel}%`,
                        height: '100%',
                        background: micLevel > 75 ? '#d96b62' : micLevel > 30 ? '#72c879' : '#d49b4c',
                        transition: 'width 0.08s ease-out',
                      }}
                    />
                  </div>
                  <span style={{ fontSize: 10, color: '#a89f87', minWidth: 26, textAlign: 'right' }}>{micLevel}%</span>
                </div>
              )}
            </div>

            {/* Speakers */}
            <div style={{ marginBottom: 6 }}>
              <label style={{ display: 'block', color: '#cbbf9a', fontSize: 11, marginBottom: 3 }}>Speakers</label>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <select
                  aria-label="Speaker device"
                  value={deviceSettings.speakerId}
                  onChange={(event) => updateDeviceSetting('speakerId', event.currentTarget.value)}
                  style={inputStyle}
                >
                  <option value="default">System/Windows Default</option>
                  {deviceSettings.speakerId !== 'default' && !audioOutputDevices.some((d) => d.deviceId === deviceSettings.speakerId) && (
                    <option value={deviceSettings.speakerId}>Selected device (unavailable)</option>
                  )}
                  {audioOutputDevices
                    .filter((d) => d.deviceId && d.deviceId !== 'default')
                    .map((d, i) => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {d.label || `Speaker ${i + 1}`}
                      </option>
                    ))}
                </select>
                <button
                  type="button"
                  onClick={() => { void playTestSound(); }}
                  style={{ ...buttonStyle, padding: '5px 8px', fontSize: 11, whiteSpace: 'nowrap' }}
                >
                  Test Sound
                </button>
              </div>
            </div>
          </div>

          {!openingHandSynced && (
            <button
              type="button"
              disabled={!aiSide || !onResyncOpeningHand || wizardRunning}
              onClick={() => {
                if (!aiSide) return;
                setShowOpeningIntro(false);
                setOpeningIntroDismissed(true);
                setOpeningStatus('');
                clearPrompts();
                setPromptQueue(buildOpeningHandPrompts(aiSide));
                setWizardRunning(true);
                setSettingsOpen(false);
              }}
              style={{
                ...buttonStyle,
                width: '100%',
                marginBottom: 10,
                opacity: aiSide && onResyncOpeningHand && !wizardRunning ? 1 : 0.55,
              }}
            >
              Start Opening Hand Wizard
            </button>
          )}

          <div style={{ borderTop: '1px solid #403522', paddingTop: 8 }}>
            <button
              type="button"
              onClick={() => setDebugOpen((open) => !open)}
              style={{
                background: 'none',
                border: 0,
                padding: 0,
                color: '#cbbf9a',
                cursor: 'pointer',
                fontSize: 12,
                fontWeight: 600,
              }}
            >
              {debugOpen ? '▾ Debug & Manual Queue Controls' : '▸ Debug & Manual Queue Controls'}
            </button>

            {debugOpen && (
              <div style={{ marginTop: 8 }}>
                <div style={{ color: '#a89f87', fontSize: 11, marginBottom: 8 }}>
                  Queued: action {snapshot.queuedOverrideCounts.actionRolls}, Hunt tiles {snapshot.queuedOverrideCounts.huntTiles}, Hunt rolls {snapshot.queuedOverrideCounts.huntRolls}, Combat {snapshot.queuedOverrideCounts.combatRolls}, cards {snapshot.queuedOverrideCounts.cardDraws}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginBottom: 8 }}>
                  <select
                    aria-label="Event card deck to scan"
                    value={scanDeck}
                    onChange={(event) => {
                      if (event.currentTarget.value === 'character' || event.currentTarget.value === 'strategy') setScanDeck(event.currentTarget.value);
                    }}
                    style={{ ...inputStyle, width: 96 }}
                  >
                    <option value="character">Character</option>
                    <option value="strategy">Strategy</option>
                  </select>
                  <button
                    type="button"
                    disabled={wizardRunning}
                    onClick={() => {
                      enqueuePrompt({
                        id: `manual-fp-draw-${scanDeck}-${Date.now()}`,
                        kind: 'scan_card',
                        side: 'fp',
                        deck: scanDeck,
                        blind: false,
                        label: `Scan Free Peoples ${scanDeck === 'character' ? 'Character' : 'Strategy'} Event card`,
                      });
                      setSettingsOpen(false);
                    }}
                    style={{ ...buttonStyle, padding: '5px 8px', fontSize: 11, opacity: wizardRunning ? 0.55 : 1 }}
                  >
                    Scan FP Draw
                  </button>
                  <button
                    type="button"
                    disabled={!aiSide || wizardRunning}
                    onClick={() => {
                      if (!aiSide) return;
                      enqueuePrompt({
                        id: `manual-ai-draw-${scanDeck}-${Date.now()}`,
                        kind: 'scan_card',
                        side: aiSide,
                        deck: scanDeck,
                        blind: true,
                        label: `Scan AI ${scanDeck === 'character' ? 'Character' : 'Strategy'} Event card (blind)`,
                      });
                      setSettingsOpen(false);
                    }}
                    style={{ ...buttonStyle, padding: '5px 8px', fontSize: 11, opacity: aiSide && !wizardRunning ? 1 : 0.55 }}
                  >
                    Scan AI Draw
                  </button>
                  <button
                    type="button"
                    disabled={!aiSide}
                    onClick={() => {
                      if (!aiSide) return;
                      const firstCardId = Object.keys(EVENT_BY_ID).find((id) => EVENT_BY_ID[id]?.side === 'Shadow') ?? '';
                      const ok = enqueueAiPlayedSlot(aiSide, firstCardId);
                      console.log('[Test AI Removal]', { ok, firstCardId, enabled: snapshot.enabled, card: EVENT_BY_ID[firstCardId] });
                      if (ok) {
                        refreshTabletopBridgeSnapshot();
                        setSettingsOpen(false);
                      }
                    }}
                    style={{ ...buttonStyle, padding: '5px 8px', fontSize: 11, opacity: aiSide ? 1 : 0.55 }}
                  >
                    Test AI Removal
                  </button>
                </div>

                <label style={{ display: 'block', marginTop: 6, color: '#cbbf9a', fontSize: 11 }}>
                  Action Dice (faces, comma-separated)
                </label>
                <div style={{ display: 'flex', gap: 5, marginTop: 3 }}>
                  <select value={actionSide} onChange={(event) => setSelectSide(event.currentTarget.value, setActionSide)} style={{ ...inputStyle, width: 88 }}>
                    <option value="fp">FP</option>
                    <option value="shadow">Shadow</option>
                  </select>
                  <input value={actionDice} onChange={(event) => setActionDice(event.currentTarget.value)} style={inputStyle} />
                  <button type="button" style={{ ...buttonStyle, padding: '4px 8px', fontSize: 11 }} onClick={() => queue(() => queueActionRoll(actionSide, parseActionFaces(actionDice)))}>
                    Queue
                  </button>
                </div>

                <label style={{ display: 'block', marginTop: 8, color: '#cbbf9a', fontSize: 11 }}>
                  Hunt Roll (level / rerolls / dice / reroll dice)
                </label>
                <div style={{ display: 'flex', gap: 4, marginTop: 3 }}>
                  <input aria-label="Hunt level" value={huntLevel} onChange={(event) => setHuntLevel(event.currentTarget.value)} style={{ ...inputStyle, width: 40 }} />
                  <input aria-label="Hunt re-roll allowance" value={huntRerolls} onChange={(event) => setHuntRerolls(event.currentTarget.value)} style={{ ...inputStyle, width: 40 }} />
                  <input aria-label="Hunt dice" value={huntDice} onChange={(event) => setHuntDice(event.currentTarget.value)} style={inputStyle} />
                  <input aria-label="Hunt re-roll dice" value={huntRerollDice} onChange={(event) => setHuntRerollDice(event.currentTarget.value)} placeholder="re-rolls" style={inputStyle} />
                  <button
                    type="button"
                    style={{ ...buttonStyle, padding: '4px 8px', fontSize: 11 }}
                    onClick={() => queue(() => queueHuntRoll(parseCount(huntLevel, 'Hunt level'), parseCount(huntRerolls, 'Hunt re-rolls'), parseD6(huntDice), huntRerollDice.trim() ? parseD6(huntRerollDice) : []))}
                  >
                    Queue
                  </button>
                </div>

                <label style={{ display: 'block', marginTop: 8, color: '#cbbf9a', fontSize: 11 }}>
                  Hunt Tile reference
                </label>
                <div style={{ display: 'flex', gap: 5, marginTop: 3 }}>
                  <input value={huntTile} onChange={(event) => setHuntTile(event.currentTarget.value)} placeholder="std:0 or spec:sh-char-17" style={inputStyle} />
                  <button type="button" style={{ ...buttonStyle, padding: '4px 8px', fontSize: 11 }} onClick={() => queue(() => queueHuntTile(parseTileRef(huntTile)))}>
                    Queue
                  </button>
                </div>

                <label style={{ display: 'block', marginTop: 8, color: '#cbbf9a', fontSize: 11 }}>
                  Combat Dice (dice / re-rolls)
                </label>
                <div style={{ display: 'flex', gap: 5, marginTop: 3 }}>
                  <select value={combatSide} onChange={(event) => setSelectSide(event.currentTarget.value, setCombatSide)} style={{ ...inputStyle, width: 88 }}>
                    <option value="fp">FP</option>
                    <option value="shadow">Shadow</option>
                  </select>
                  <input aria-label="Combat dice" value={combatDice} onChange={(event) => setCombatDice(event.currentTarget.value)} style={inputStyle} />
                  <input aria-label="Combat re-roll dice" value={combatRerollDice} onChange={(event) => setCombatRerollDice(event.currentTarget.value)} placeholder="re-rolls" style={inputStyle} />
                  <button
                    type="button"
                    style={{ ...buttonStyle, padding: '4px 8px', fontSize: 11 }}
                    onClick={() => queue(() => {
                      const dice = parseD6(combatDice);
                      queueCombatRoll(combatSide, dice.length, dice, combatRerollDice.trim() ? parseD6(combatRerollDice) : []);
                    })}
                  >
                    Queue
                  </button>
                </div>

                {error && <div role="alert" style={{ marginTop: 7, color: '#ff9b9b', fontSize: 11 }}>{error}</div>}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 3. Mode B Simple-Action Controls (on human's turn unless Open Map is active) */}
      {showModeBOverlay && view && (
        <ModeBOverlay
          view={view}
          me={me}
          legalActions={legalActions}
          activeDie={activeDie}
          playEventActs={playEventActs}
          busy={busy}
          errorMsg={errorMsg}
          pendingDiePick={pendingDiePick}
          mordorHeld={mordorHeld}
          skipPicking={skipPicking}
          ringFrom={ringFrom}
          onSelectDie={(face) => {
            setPendingDiePick(null);
            setSkipPicking(false);
            setSelectedDie((prev) => (prev === face ? null : face));
          }}
          onSubmit={submitModeBAction}
          onCancelDiePick={() => setPendingDiePick(null)}
          onSetMordorHeld={setMordorHeld}
          onToggleSkipPicking={() => setSkipPicking((v) => !v)}
          onSetRingFrom={setRingFrom}
          onOpenMap={() => setMapOpen(true)}
          onVoiceHandler={handleModeBVoiceRegistration}
          buttonStyle={buttonStyle}
          primaryButtonStyle={primaryButtonStyle}
          mapButtonStyle={mapButtonStyle}
        />
      )}
    </>
  );
}

function ModeBOverlay({
  view,
  me,
  legalActions,
  activeDie,
  playEventActs,
  busy,
  errorMsg,
  pendingDiePick,
  mordorHeld,
  skipPicking,
  ringFrom,
  onSelectDie,
  onSubmit,
  onCancelDiePick,
  onSetMordorHeld,
  onToggleSkipPicking,
  onSetRingFrom,
  onOpenMap,
  onVoiceHandler,
  buttonStyle,
  primaryButtonStyle,
  mapButtonStyle,
}: {
  view: GameState;
  me: Side;
  legalActions: WotrAction[];
  activeDie: DieFace | null;
  playEventActs: Extract<WotrAction, { kind: 'playEvent' }>[];
  busy: boolean;
  errorMsg: string | null;
  pendingDiePick: WotrAction | null;
  mordorHeld: WotrAction | null;
  skipPicking: boolean;
  ringFrom: DieFace | null;
  onSelectDie: (face: DieFace | null) => void;
  onSubmit: (a: WotrAction) => void;
  onCancelDiePick: () => void;
  onSetMordorHeld: (a: WotrAction | null) => void;
  onToggleSkipPicking: () => void;
  onSetRingFrom: (face: DieFace | null) => void;
  onOpenMap: () => void;
  onVoiceHandler?: (handler: ((transcript: string) => boolean) | null) => void;
  buttonStyle: React.CSSProperties;
  primaryButtonStyle: React.CSSProperties;
  mapButtonStyle: React.CSSProperties;
}) {
  const orderedActions = useMemo(() => inNationOrder(legalActions), [legalActions]);
  const filteredActions = useMemo(() => {
    if (!activeDie) return orderedActions;
    return orderedActions.filter((a) => dieAllowsAction(a, view, me, activeDie));
  }, [orderedActions, activeDie, view, me]);

  const spatialLabels = useMemo(() => spatialActionSummary(filteredActions), [filteredActions]);
  const allSpatialLabels = useMemo(() => spatialActionSummary(orderedActions), [orderedActions]);

  const pendingChoice = view.pendingChoice;
  const isSimplePending = !!pendingChoice && (
    SIMPLE_PENDING_KINDS.has(pendingChoice.kind)
    || (pendingChoice.kind === 'eventTarget' && eventChoiceInModal(orderedActions))
  );

  // Action groupings for non-pendingChoice or mid-action states
  const enterMordorAct = orderedActions.find((a) => a.kind === 'enterMordor');
  const skipFellowshipAct = orderedActions.find((a) => a.kind === 'skipFellowshipPhase');
  const changeGuideActs = orderedActions.filter((a): a is Extract<WotrAction, { kind: 'changeGuide' }> => a.kind === 'changeGuide');
  const allocateHuntActs = orderedActions.filter((a): a is Extract<WotrAction, { kind: 'allocateHunt' }> => a.kind === 'allocateHunt');

  const passAct = orderedActions.find((a) => a.kind === 'pass');
  const doneAct = orderedActions.find((a) =>
    a.kind === 'charMove2'
    || (a.kind === 'armyMove2' && a.done)
    || (a.kind === 'recruitSecond' && a.done)
    || (a.kind === 'eventTarget' && a.done)
    || a.kind === 'freeCharEvent',
  );

  const ringActs = orderedActions.filter((a): a is Extract<WotrAction, { kind: 'useElvenRing' }> => a.kind === 'useElvenRing');
  const ringFromFaces = [...new Set(ringActs.map((a) => a.from))];

  const skipActs = filteredActions.filter((a): a is Extract<WotrAction, { kind: 'skipDie' }> => a.kind === 'skipDie');
  const skipFaces = [...new Set(skipActs.map((a) => a.face))];

  const simpleResolutionActs = filteredActions.filter((a) =>
    a.kind === 'moveFellowship'
    || a.kind === 'hideFellowship'
    || a.kind === 'drawEvent'
    || a.kind === 'diplomaticAction'
    || a.kind === 'companionMuster'
    || a.kind === 'sarumanMuster'
    || a.kind === 'bringUpgrade'
    || a.kind === 'forceDiscardCard',
  );

  // Any remaining non-spatial pendingChoice actions (advanceChoice, relieveAdvance, besiegerAdvance, simple eventTarget, etc.)
  const simplePendingActs = orderedActions.filter((a) => !isSpatialAction(a) && a !== doneAct && a !== passAct);

  const myDice = view.dice[me] ?? [];
  const myUsedDice = view.usedDice?.[me] ?? [];

  const handleFellowshipClick = (action: WotrAction) => {
    if (enterMordorAct && (action.kind === 'skipFellowshipPhase' || action.kind === 'changeGuide')) {
      onSetMordorHeld(action);
      return;
    }
    onSubmit(action);
  };

  const voiceHandlerRef = useRef<(transcript: string) => boolean>(() => false);

  voiceHandlerRef.current = (transcript: string) => {
    // 1. Die Disambiguation
    if (pendingDiePick) {
      const disambigCommands: { candidate: VoiceCommandCandidate; run: () => void }[] = [
        {
          candidate: { id: 'disambig-cancel', phrases: ['cancel'] },
          run: () => onCancelDiePick(),
        },
      ];
      for (const face of dieOptions(pendingDiePick, view, me)) {
        disambigCommands.push({
          candidate: { id: `disambig-face-${face}`, phrases: dieFacePhrases(face) },
          run: () => {
            onCancelDiePick();
            onSubmit({ ...pendingDiePick, die: face } as WotrAction);
          },
        });
      }
      const matched = matchVoiceCommand(transcript, disambigCommands.map((c) => c.candidate));
      if (matched) {
        disambigCommands.find((c) => c.candidate.id === matched)?.run();
        return true;
      }
      return false;
    }

    // 2. Mordor Confirmation
    if (mordorHeld && enterMordorAct) {
      const mordorCommands: { candidate: VoiceCommandCandidate; run: () => void }[] = [
        {
          candidate: { id: 'mordor-enter', phrases: ['enter mordor', 'mordor first'] },
          run: () => {
            onSetMordorHeld(null);
            onSubmit(enterMordorAct);
          },
        },
        {
          candidate: { id: 'mordor-continue', phrases: ['end anyway', 'skip anyway', 'continue anyway'] },
          run: () => {
            const a = mordorHeld;
            onSetMordorHeld(null);
            onSubmit(a);
          },
        },
        {
          candidate: { id: 'mordor-cancel', phrases: ['cancel'] },
          run: () => onSetMordorHeld(null),
        },
      ];
      const matched = matchVoiceCommand(transcript, mordorCommands.map((c) => c.candidate));
      if (matched) {
        mordorCommands.find((c) => c.candidate.id === matched)?.run();
        return true;
      }
      return false;
    }

    // 3. Simple PendingChoice
    if (pendingChoice && (isSimplePending || simplePendingActs.length > 0 || !!doneAct) && !isSimpleChoiceEmpty(pendingChoice.kind, simplePendingActs, !!doneAct)) {
      const pendingCommands: { candidate: VoiceCommandCandidate; run: () => void }[] = [];
      if (doneAct) {
        pendingCommands.push({
          candidate: { id: 'pending-done', phrases: ['done', 'finish', describeAction(doneAct, view)] },
          run: () => onSubmit(doneAct),
        });
      }
      if (pendingChoice.kind === 'discardCard') {
        const discardActs = simplePendingActs.filter(
          (a): a is Extract<WotrAction, { kind: 'discardCard' }> => a.kind === 'discardCard',
        );
        const discardCards = discardActs.map((a) => ({
          id: a.card,
          name: EVENT_BY_ID[a.card]?.name ?? cardName(a.card),
        }));
        const cardCandidates = buildCardVoiceCandidates(discardCards, 'discard');
        for (const cand of cardCandidates) {
          const action = discardActs.find((a) => a.card === cand.id);
          if (action) {
            pendingCommands.push({
              candidate: cand,
              run: () => onSubmit(action),
            });
          }
        }
      } else {
        simplePendingActs.forEach((action, index) => {
          const label = action.kind === 'playCombatCard' && action.cardId
            ? combatTitle(action.cardId)
            : describeAction(action, view);
          pendingCommands.push({
            candidate: { id: `simple-pending-${index}`, phrases: [label] },
            run: () => onSubmit(action),
          });
        });
      }
      const matched = matchVoiceCommand(transcript, pendingCommands.map((c) => c.candidate));
      if (matched) {
        pendingCommands.find((c) => c.candidate.id === matched)?.run();
        return true;
      }
      return false;
    }

    // 4. Non-pendingChoice Phases
    if (!pendingChoice) {
      const phaseCommands: { candidate: VoiceCommandCandidate; run: () => void }[] = [];

      if (view.phase === 'fellowship') {
        if (enterMordorAct) {
          phaseCommands.push({
            candidate: { id: 'fellowship-enter-mordor', phrases: ['enter mordor', 'mordor'] },
            run: () => onSubmit(enterMordorAct),
          });
        }
        if (skipFellowshipAct) {
          phaseCommands.push({
            candidate: {
              id: 'fellowship-skip',
              phrases: [
                'end the fellowship phase',
                'end fellowship phase',
                'end fellowship',
                'fellowship phase',
                'and the fellowship phase',
                'and fellowship phase',
                'and the fellowship',
                'and fellowship',
                'and phase',
                'end phase',
                'skip',
                'skip fellowship',
              ],
            },
            run: () => handleFellowshipClick(skipFellowshipAct),
          });
        }
        for (const action of changeGuideActs) {
          const compName = charName(action.companion).toLowerCase();
          const shortName = compName.split(' ')[0] ?? compName;
          const phrases = new Set<string>([
            compName,
            shortName,
            `make ${shortName} the guide`,
            `change guide to ${shortName}`,
          ]);
          if (shortName !== compName) {
            phrases.add(`make ${compName} the guide`);
            phrases.add(`change guide to ${compName}`);
          }
          phaseCommands.push({
            candidate: {
              id: `fellowship-guide-${action.companion}`,
              phrases: Array.from(phrases),
            },
            run: () => handleFellowshipClick(action),
          });
        }
      } else if (view.phase === 'huntAllocation' && allocateHuntActs.length > 0) {
        const numberWords: Record<number, string> = {
          0: 'zero',
          1: 'one',
          2: 'two',
          3: 'three',
          4: 'four',
          5: 'five',
          6: 'six',
        };
        for (const action of allocateHuntActs) {
          const n = action.dice;
          const word = numberWords[n];
          const phrases = [`allocate ${n}`, String(n)];
          if (word) {
            phrases.push(`allocate ${word}`, word);
          }
          phaseCommands.push({
            candidate: { id: `hunt-allocate-${n}`, phrases },
            run: () => onSubmit(action),
          });
        }
      } else if (view.phase === 'actionResolution') {
        if (activeDie) {
          phaseCommands.push({
            candidate: { id: 'action-show-all', phrases: ['show all', 'all dice', 'show all dice'] },
            run: () => onSelectDie(null),
          });
        }
        if (doneAct) {
          phaseCommands.push({
            candidate: { id: 'action-done', phrases: ['done', 'finish'] },
            run: () => onSubmit(doneAct),
          });
        } else if (passAct && !activeDie && !busy) {
          phaseCommands.push({
            candidate: { id: 'action-pass', phrases: ['pass'] },
            run: () => onSubmit(passAct),
          });
        }

        // Simple actions
        for (const action of simpleResolutionActs) {
          if (action.kind === 'moveFellowship') {
            phaseCommands.push({
              candidate: { id: 'action-move-fellowship', phrases: ['move fellowship', 'move'] },
              run: () => onSubmit(action),
            });
          } else if (action.kind === 'hideFellowship') {
            phaseCommands.push({
              candidate: { id: 'action-hide-fellowship', phrases: ['hide fellowship', 'hide'] },
              run: () => onSubmit(action),
            });
          } else if (action.kind === 'drawEvent') {
            const deck = action.deck;
            phaseCommands.push({
              candidate: {
                id: `action-draw-${deck}`,
                phrases: deck === 'character'
                  ? ['draw character', 'draw character card', 'draw character event card']
                  : ['draw strategy', 'draw strategy card', 'draw strategy event card'],
              },
              run: () => onSubmit(action),
            });
          } else if (action.kind === 'diplomaticAction') {
            const nationId = action.nation;
            const nationDisplay = (nationId === 'north' ? 'the north' : nationName(nationId)).toLowerCase();
            const nationVariants = [nationDisplay];
            if (nationId === 'north') {
              nationVariants.push('north');
            } else if (nationId !== nationDisplay) {
              nationVariants.push(nationId);
            }
            const phrases: string[] = [];
            for (const n of nationVariants) {
              phrases.push(n, `advance ${n}`, `diplomacy ${n}`, `diplomacy advance ${n}`);
            }
            phaseCommands.push({
              candidate: {
                id: `action-advance-${nationId}`,
                phrases,
              },
              run: () => onSubmit(action),
            });
          } else {
            phaseCommands.push({
              candidate: {
                id: `action-simple-${action.kind}`,
                phrases: [describeAction(action, view)],
              },
              run: () => onSubmit(action),
            });
          }
        }

        // Elven Ring Controls
        if (ringActs.length > 0) {
          if (!ringFrom) {
            for (const from of ringFromFaces) {
              const name = faceName(from).toLowerCase();
              const phrases = [`ring ${name}`, `use ring ${name}`];
              if (from === 'armyMuster') {
                phrases.push('ring army muster', 'ring muster army', 'ring hybrid');
              }
              phaseCommands.push({
                candidate: { id: `ring-from-${from}`, phrases },
                run: () => onSetRingFrom(from),
              });
            }
          } else {
            for (const action of ringActs.filter((a) => a.from === ringFrom)) {
              const phrases: string[] = [];
              if (action.to === 'eye') {
                phrases.push('eye', 'sauron', 'hunt box');
              } else {
                phrases.push(faceName(action.to).toLowerCase());
                if (action.to === 'armyMuster') {
                  phrases.push('army muster', 'muster army', 'hybrid', 'double');
                }
              }
              phaseCommands.push({
                candidate: { id: `ring-to-${action.to}`, phrases },
                run: () => {
                  onSetRingFrom(null);
                  onSubmit(action);
                },
              });
            }
            phaseCommands.push({
              candidate: { id: 'ring-cancel', phrases: ['cancel'] },
              run: () => onSetRingFrom(null),
            });
          }
        }

        // Event cards in hand
        if (playEventActs.length > 0) {
          const eventCards = playEventActs.map((a) => ({
            id: a.cardId,
            name: EVENT_BY_ID[a.cardId]?.name ?? cardName(a.cardId),
          }));
          const cardCandidates = buildCardVoiceCandidates(eventCards, 'play');
          for (const cand of cardCandidates) {
            const action = playEventActs.find((a) => a.cardId === cand.id);
            if (action) {
              phaseCommands.push({
                candidate: cand,
                run: () => onSubmit(action),
              });
            }
          }
        }

        // Discard die
        if (skipActs.length > 0) {
          if (skipFaces.length === 1) {
            const face = skipFaces[0]!;
            const name = faceName(face).toLowerCase();
            phaseCommands.push({
              candidate: {
                id: 'action-discard-single',
                phrases: ['discard', `discard ${name}`, `discard ${face}`],
              },
              run: () => onSubmit(skipActs[0]!),
            });
          } else if (!skipPicking) {
            phaseCommands.push({
              candidate: {
                id: 'action-discard-start',
                phrases: ['discard', 'discard die', 'discard action die'],
              },
              run: () => onToggleSkipPicking(),
            });
          } else {
            for (const face of skipFaces) {
              const name = faceName(face).toLowerCase();
              phaseCommands.push({
                candidate: {
                  id: `action-discard-face-${face}`,
                  phrases: [`discard ${name}`, `discard ${face}`, name, face],
                },
                run: () => onSubmit({ kind: 'skipDie', face }),
              });
            }
          }
        }
      }

      const matched = matchVoiceCommand(transcript, phaseCommands.map((c) => c.candidate));
      if (matched) {
        phaseCommands.find((c) => c.candidate.id === matched)?.run();
        return true;
      }
    }

    return false;
  };

  useEffect(() => {
    onVoiceHandler?.((t) => voiceHandlerRef.current(t));
    return () => {
      onVoiceHandler?.(null);
    };
  }, [onVoiceHandler]);

  return (
    <div style={{
      position: 'fixed',
      inset: 0,
      top: 44,
      zIndex: 52,
      background: '#0e0b08',
      color: '#f0e9d8',
      fontFamily: 'system-ui',
      overflowY: 'auto',
      padding: '20px 16px 36px',
    }}>
      <div style={{ maxWidth: 740, width: '100%', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 14 }}>
        {/* Header & Context Strip */}
        <div style={{
          background: '#1c1710',
          border: '1px solid #5a4a2a',
          borderRadius: 10,
          padding: '12px 16px',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
        }}>
          <div>
            <div style={{ fontSize: 16, fontWeight: 700, color: '#ffe4a8' }}>
              {me === 'fp' ? 'Free Peoples' : 'Shadow'} — {phaseLabel(view.phase)}
            </div>
            <div style={{ fontSize: 12, color: '#cbbf9a', marginTop: 3 }}>
              Corruption: <b>{view.fellowship.corruption}/12</b> · Progress: <b>{view.fellowship.progress}</b> · Fellowship:{' '}
              <b>{view.fellowship.hidden ? 'Hidden' : 'Revealed'}</b> · Hunt Box: <b>{view.hunt.box}</b>
            </div>
          </div>
          <button type="button" onClick={onOpenMap} style={mapButtonStyle}>
            🗺 Open Map
          </button>
        </div>

        {errorMsg && (
          <div role="alert" style={{ background: '#5b1e1e', border: '1px solid #a8413a', color: '#fff', padding: '8px 12px', borderRadius: 8, fontSize: 13 }}>
            ⚠ {errorMsg}
          </div>
        )}

        {/* Inline Die Disambiguation Prompt */}
        {pendingDiePick && (
          <div style={{
            background: '#3a2a12',
            border: '2px solid #c9a24a',
            borderRadius: 10,
            padding: 14,
          }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: '#ffe4a8', marginBottom: 10 }}>
              Which die pays for {pendingDiePick.kind === 'playEvent' ? cardName(pendingDiePick.cardId) : describeAction(pendingDiePick, view)}?
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
              {dieOptions(pendingDiePick, view, me).map((face) => (
                <button
                  key={face}
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    onCancelDiePick();
                    onSubmit({ ...pendingDiePick, die: face } as WotrAction);
                  }}
                  style={{ cursor: 'pointer', background: 'none', border: 0, padding: 0 }}
                >
                  <DieTag face={face} />
                </button>
              ))}
              <button type="button" onClick={onCancelDiePick} style={{ ...buttonStyle, marginLeft: 'auto', padding: '4px 10px', fontSize: 12 }}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* Simple PendingChoice & Mid-Action Prompts (Combat, Hunt, Discard, Guide, Done, etc.) */}
        {pendingChoice && (isSimplePending || simplePendingActs.length > 0 || !!doneAct) && !isSimpleChoiceEmpty(pendingChoice.kind, simplePendingActs, !!doneAct) && (
          <section style={{ background: '#1c1710', border: '1px solid #7a5f24', borderRadius: 10, padding: 16 }}>
            {view.pendingCombat && (
              <div style={{ borderBottom: '1px solid #3a3020', paddingBottom: 10, marginBottom: 12, fontSize: 13 }}>
                <div style={{ color: '#e6b85a', fontWeight: 700, textTransform: 'uppercase', fontSize: 11, letterSpacing: 0.8 }}>
                  {view.pendingCombat.siege ? '⚔ Siege' : '⚔ Battle'} — Round {view.pendingCombat.round + 1}
                </div>
                <div style={{ marginTop: 3 }}>
                  <b>{view.pendingCombat.attacker === 'fp' ? 'Free Peoples' : 'Shadow'}</b> attacks{' '}
                  <b>{regionName(view.pendingCombat.to)}</b> (from {regionName(view.pendingCombat.from)})
                </div>
                <div style={{ marginTop: 4, color: '#cbbf9a', fontSize: 12 }}>
                  Attacker hits: <b>{view.pendingCombat.atkHits}</b> · Defender hits: <b>{view.pendingCombat.defHits}</b>
                  {view.pendingCombat.atkRoll ? ` · Atk roll: [${view.pendingCombat.atkRoll.dice.join(', ')}]` : ''}
                  {view.pendingCombat.defRoll ? ` · Def roll: [${view.pendingCombat.defRoll.dice.join(', ')}]` : ''}
                </div>
              </div>
            )}

            <div style={{ fontSize: 16, fontWeight: 700, color: '#ffe4a8', marginBottom: 10 }}>
              {pendingChoice.kind === 'eventTarget'
                ? `${cardName(((pendingChoice.data as { card?: string } | undefined)?.card) ?? '')} — Choose Resolution`
                : CHOICE_HEADING[pendingChoice.kind] ?? pendingChoice.kind}
            </div>

            {pendingChoice.kind === 'huntDamage' && (
              <div style={{ fontSize: 13, color: '#e9b', marginBottom: 10 }}>
                Hunt damage: <b>{(pendingChoice.data as { damage?: number } | undefined)?.damage ?? '?'}</b>
                {(pendingChoice.data as { source?: string } | undefined)?.source
                  ? ` (${(pendingChoice.data as { source?: string }).source})`
                  : ''}
              </div>
            )}

            {pendingChoice.kind === 'discardCard' && (
              <div style={{ fontSize: 13, color: '#cbbf9a', marginBottom: 10 }}>
                You hold {view.cards[me].hand.length} cards (hand limit is 6). Choose a card to discard:
              </div>
            )}

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {doneAct && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onSubmit(doneAct)}
                  style={primaryButtonStyle}
                >
                  {describeAction(doneAct, view)}
                </button>
              )}
              {simplePendingActs.map((action, index) => (
                <button
                  key={index}
                  type="button"
                  disabled={busy}
                  onClick={() => onSubmit(action)}
                  style={{ ...primaryButtonStyle, textAlign: 'left' }}
                >
                  {action.kind === 'playCombatCard' && action.cardId
                    ? combatTitle(action.cardId)
                    : describeAction(action, view)}
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Fellowship Phase Controls */}
        {!pendingChoice && view.phase === 'fellowship' && (
          <section style={{ background: '#1c1710', border: '1px solid #5a4a2a', borderRadius: 10, padding: 16 }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: '#e6b85a', marginBottom: 10 }}>
              Fellowship Phase (Guide: {charName(view.fellowship.guide)})
            </div>

            {enterMordorAct && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onSubmit(enterMordorAct)}
                style={{
                  ...buttonStyle,
                  width: '100%',
                  marginBottom: 10,
                  background: '#5a1f12',
                  color: '#ffd0a0',
                  border: '1px solid #b4502a',
                  fontSize: 15,
                  padding: '10px 14px',
                }}
              >
                🌋 Enter Mordor
              </button>
            )}

            {mordorHeld && enterMordorAct && (
              <div style={{
                background: '#3a2a12',
                border: '1px solid #6a531f',
                borderRadius: 8,
                padding: 10,
                marginBottom: 10,
                fontSize: 13,
                color: '#f0d090',
              }}>
                <div style={{ marginBottom: 8 }}>
                  ⚑ The Fellowship has not entered Mordor. {mordorHeld.kind === 'changeGuide' ? 'Changing the Guide ends the Fellowship phase' : 'Ending the Fellowship phase'} means it cannot enter until next turn.
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button type="button" disabled={busy} onClick={() => { onSetMordorHeld(null); onSubmit(enterMordorAct); }} style={primaryButtonStyle}>
                    Enter Mordor first
                  </button>
                  <button type="button" disabled={busy} onClick={() => { const a = mordorHeld; onSetMordorHeld(null); onSubmit(a); }} style={buttonStyle}>
                    {mordorHeld.kind === 'changeGuide' ? 'Change Guide anyway' : 'End phase anyway'}
                  </button>
                  <button type="button" onClick={() => onSetMordorHeld(null)} style={buttonStyle}>Cancel</button>
                </div>
              </div>
            )}

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {skipFellowshipAct && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleFellowshipClick(skipFellowshipAct)}
                  style={primaryButtonStyle}
                >
                  {describeAction(skipFellowshipAct, view)}
                </button>
              )}
              {changeGuideActs.map((action) => (
                <button
                  key={action.companion}
                  type="button"
                  disabled={busy}
                  onClick={() => handleFellowshipClick(action)}
                  style={buttonStyle}
                >
                  {describeAction(action, view)}
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Hunt Allocation Phase Controls */}
        {!pendingChoice && view.phase === 'huntAllocation' && allocateHuntActs.length > 0 && (
          <section style={{ background: '#1c1710', border: '1px solid #5a4a2a', borderRadius: 10, padding: 16 }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: '#e6b85a', marginBottom: 10 }}>
              Hunt Allocation
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {allocateHuntActs.map((action) => (
                <button
                  key={action.dice}
                  type="button"
                  disabled={busy}
                  onClick={() => onSubmit(action)}
                  style={primaryButtonStyle}
                >
                  {describeAction(action, view)}
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Action Resolution Controls */}
        {!pendingChoice && view.phase === 'actionResolution' && (
          <section style={{ background: '#1c1710', border: '1px solid #5a4a2a', borderRadius: 10, padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
            {/* Die-Face Selector */}
            {!pendingChoice && (
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                  <span style={{ fontSize: 12, color: '#cbbf9a', fontWeight: 600 }}>
                    Action Dice ({myDice.length} left{activeDie ? ` · filtering by ${faceName(activeDie)}` : ''})
                  </span>
                  {activeDie && (
                    <button type="button" onClick={() => onSelectDie(null)} style={{ ...buttonStyle, padding: '2px 8px', fontSize: 11 }}>
                      Show all dice
                    </button>
                  )}
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                  {myDice.length === 0 && <span style={{ fontSize: 12, color: '#776', fontStyle: 'italic' }}>No unused dice</span>}
                  {myDice.map((face, index) => {
                    const info = FACE[face] ?? { label: face, bg: '#555' };
                    const selected = activeDie === face;
                    return (
                      <button
                        key={`die-${index}`}
                        type="button"
                        onClick={() => onSelectDie(face)}
                        style={{
                          background: info.bg,
                          color: '#fff',
                          borderRadius: 6,
                          padding: '6px 11px',
                          fontSize: 13,
                          fontWeight: 700,
                          cursor: 'pointer',
                          border: selected ? '2px solid #ffe08a' : '2px solid transparent',
                          boxShadow: selected ? '0 0 8px #ffd86a' : undefined,
                        }}
                      >
                        {info.label}
                      </button>
                    );
                  })}
                  {myUsedDice.map((face, index) => {
                    const info = FACE[face] ?? { label: face, bg: '#555' };
                    return (
                      <span
                        key={`used-${index}`}
                        style={{
                          background: info.bg,
                          color: '#fff',
                          borderRadius: 6,
                          padding: '6px 11px',
                          fontSize: 13,
                          fontWeight: 600,
                          opacity: 0.35,
                        }}
                      >
                        {info.label}
                      </span>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Done / Pass Prominent Button */}
            {(doneAct || view.phase === 'actionResolution') && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {doneAct && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onSubmit(doneAct)}
                    style={{ ...primaryButtonStyle, flex: 1 }}
                  >
                    {describeAction(doneAct, view)}
                  </button>
                )}
                {!doneAct && (
                  <button
                    type="button"
                    disabled={busy || !passAct || !!activeDie}
                    title={activeDie ? 'Clear die selection to Pass' : !passAct ? 'Pass is only legal when you have fewer Action dice than your opponent' : undefined}
                    onClick={() => passAct && onSubmit(passAct)}
                    style={{
                      ...primaryButtonStyle,
                      flex: 1,
                      opacity: !passAct || !!activeDie ? 0.45 : 1,
                      cursor: !passAct || !!activeDie ? 'default' : 'pointer',
                    }}
                  >
                    Pass
                  </button>
                )}
              </div>
            )}

            {/* Simple Action Resolution Buttons */}
            {simpleResolutionActs.length > 0 && (
              <div>
                <div style={{ fontSize: 12, color: '#cbbf9a', fontWeight: 600, marginBottom: 6 }}>
                  Simple Actions
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {simpleResolutionActs.map((action, index) => {
                    const opts = dieOptions(action, view, me);
                    const displayDie = activeDie ?? trivialDie(opts, action.kind) ?? (opts.length === 1 ? opts[0] : null);
                    return (
                      <button
                        key={index}
                        type="button"
                        disabled={busy}
                        onClick={() => onSubmit(action)}
                        style={{ ...buttonStyle, display: 'inline-flex', alignItems: 'center', gap: 8 }}
                      >
                        {displayDie && <DieTag face={displayDie} />}
                        <span>{describeAction(action, view)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Elven Ring Controls */}
            {ringActs.length > 0 && (
              <div style={{ borderTop: '1px solid #332a1c', paddingTop: 10 }}>
                <div style={{ fontSize: 12, color: '#cbbf9a', fontWeight: 600, marginBottom: 6 }}>
                  Elven Rings ({view.elvenRings.filter((r) => r === me).length} ready)
                </div>
                {!ringFrom ? (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                    <span style={{ fontSize: 12, color: '#a89f87' }}>Change die:</span>
                    {ringFromFaces.map((from) => (
                      <button
                        key={from}
                        type="button"
                        disabled={busy}
                        onClick={() => onSetRingFrom(from)}
                        style={buttonStyle}
                      >
                        {faceName(from)} → …
                      </button>
                    ))}
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                    <span style={{ fontSize: 12, color: '#ffe4a8' }}>Change {aFace(ringFrom)} die to:</span>
                    {ringActs.filter((a) => a.from === ringFrom).map((action) => (
                      <button
                        key={`${action.from}-${action.to}`}
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          onSetRingFrom(null);
                          onSubmit(action);
                        }}
                        style={primaryButtonStyle}
                      >
                        {action.to === 'eye' ? 'Eye (→ Hunt Box)' : faceName(action.to)}
                      </button>
                    ))}
                    <button type="button" onClick={() => onSetRingFrom(null)} style={{ ...buttonStyle, padding: '4px 9px', fontSize: 11 }}>
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Event Cards in Hand */}
            {playEventActs.length > 0 && (
              <div style={{ borderTop: '1px solid #332a1c', paddingTop: 10 }}>
                <div style={{ color: '#cbbf9a', fontSize: 12, fontWeight: 600 }}>
                  Event Cards in Hand ({playEventActs.length})
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                  {playEventActs.map((action) => {
                    const opts = dieOptions(action, view, me);
                    const displayDie = activeDie ?? trivialDie(opts, action.kind) ?? (opts.length === 1 ? opts[0] : null);
                    const cardMeta = EVENT_BY_ID[action.cardId];
                    const title = cardMeta?.name ?? cardName(action.cardId);
                    const deck: Deck = cardMeta?.deck === 'Character' ? 'character' : 'strategy';
                    return (
                      <div key={action.cardId} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onSubmit(action)}
                          style={{ ...buttonStyle, display: 'inline-flex', alignItems: 'center', gap: 7 }}
                        >
                          {displayDie && <DieTag face={displayDie} />}
                          <span>{title}</span>
                        </button>
                        <button
                          type="button"
                          title={`Wrong card detected? Fix "${title}"`}
                          onClick={() => {
                            enqueuePrompt(buildHumanCardFixPrompt(me, action.cardId, title, deck));
                          }}
                          style={{
                            ...buttonStyle,
                            padding: '7px 7px',
                            fontSize: 11,
                            color: '#ffd1c8',
                            background: '#4a231c',
                            borderColor: '#a84d40',
                          }}
                        >
                          Fix
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Discard Die (skipDie) */}
            {skipActs.length > 0 && (
              <div style={{ borderTop: '1px solid #332a1c', paddingTop: 10 }}>
                {skipFaces.length === 1 ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onSubmit(skipActs[0]!)}
                    style={{ ...buttonStyle, display: 'inline-flex', alignItems: 'center', gap: 8 }}
                  >
                    <DieTag face={skipFaces[0]!} />
                    <span>Discard {aFace(skipFaces[0]!)} die</span>
                  </button>
                ) : (
                  <div>
                    <button type="button" disabled={busy} onClick={onToggleSkipPicking} style={buttonStyle}>
                      Discard an Action die (no effect)
                    </button>
                    {skipPicking && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8, alignItems: 'center' }}>
                        <span style={{ fontSize: 12, color: '#cbbf9a' }}>Discard:</span>
                        {skipFaces.map((face) => (
                          <button
                            key={face}
                            type="button"
                            disabled={busy}
                            onClick={() => onSubmit({ kind: 'skipDie', face })}
                            style={{ cursor: 'pointer', background: 'none', border: 0, padding: 0 }}
                          >
                            <DieTag face={face} />
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {/* Spatial Actions -> Open Map Prompt */}
        {(spatialLabels.length > 0 || (activeDie && allSpatialLabels.length > 0)) && (
          <section style={{
            background: '#19291b',
            border: '1px solid #4e7d46',
            borderRadius: 10,
            padding: 16,
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}>
            <div>
              <div style={{ fontSize: 14, fontWeight: 700, color: '#cfe6c0' }}>
                Map Actions Available
              </div>
              <div style={{ fontSize: 12, color: '#a8cca0', marginTop: 3 }}>
                {(spatialLabels.length > 0 ? spatialLabels : allSpatialLabels).join(' · ')}
              </div>
            </div>
            <button type="button" onClick={onOpenMap} style={{ ...mapButtonStyle, padding: '10px 18px', fontSize: 14 }}>
              🗺 Open Map
            </button>
          </section>
        )}
      </div>
    </div>
  );
}

function isSimpleChoiceEmpty(kind: string, acts: WotrAction[], hasDone: boolean): boolean {
  if (acts.length > 0 || hasDone) return false;
  return !SIMPLE_PENDING_KINDS.has(kind);
}

function ScanCardBackPreview({ side, deck }: { side: Side | string; deck: Deck | string }) {
  const normalizedSide: 'fp' | 'shadow' = side === 'shadow' ? 'shadow' : 'fp';
  const deckLabel = String(deck).toLowerCase() === 'character' ? 'Character' : 'Strategy';
  const artUrl = useCardArt(backId(normalizedSide, deckLabel));
  const sideName = normalizedSide === 'fp' ? 'Free Peoples' : 'Shadow';
  const sideBg = normalizedSide === 'shadow' ? '#4a1c1c' : '#1b3350';
  const deckBg = deckLabel === 'Character' ? FACE.character.bg : FACE.armyMuster.bg;

  return (
    <div
      style={{
        width: 160,
        minHeight: 240,
        flexShrink: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 8,
        overflow: 'hidden',
        border: '1px solid #5a4a2a',
        background: '#120f0b',
        boxSizing: 'border-box',
      }}
      title={`${sideName} ${deckLabel} Event Card Back`}
    >
      {artUrl ? (
        <img
          src={artUrl}
          alt={`${sideName} ${deckLabel} Card Back`}
          style={{
            width: '100%',
            height: '100%',
            maxHeight: 280,
            objectFit: 'contain',
            borderRadius: 7,
            userSelect: 'none',
          }}
        />
      ) : (
        <div
          style={{
            width: '100%',
            height: '100%',
            minHeight: 240,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'center',
            alignItems: 'center',
            gap: 12,
            padding: 14,
            boxSizing: 'border-box',
            background: `repeating-linear-gradient(45deg, ${sideBg}, ${sideBg} 8px, rgba(0,0,0,0.3) 8px, rgba(0,0,0,0.3) 16px)`,
            border: '2px solid #c9a24a66',
            borderRadius: 7,
            userSelect: 'none',
          }}
        >
          <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, color: '#e6b85a', fontWeight: 700, textAlign: 'center' }}>
            {sideName}
          </div>
          <div
            style={{
              fontSize: 13,
              fontWeight: 800,
              color: '#fff',
              background: deckBg,
              borderRadius: 4,
              padding: '4px 10px',
              boxShadow: '0 2px 4px rgba(0,0,0,0.5)',
              textAlign: 'center',
              letterSpacing: 0.5,
            }}
          >
            {deckLabel}
          </div>
          <div style={{ fontSize: 10, color: '#cbbf9a', fontStyle: 'italic', textAlign: 'center' }}>
            Event Card Back
          </div>
        </div>
      )}
    </div>
  );
}

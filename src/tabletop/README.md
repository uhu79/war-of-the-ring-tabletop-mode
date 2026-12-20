# Tabletop Mode

Physical-tabletop + webcam-scanner integration for `johnchampaign/war-of-the-ring`.

## Upstream Hooks
All custom logic lives in `src/tabletop/`. The table below tracks the minimal hooks placed in upstream files so rebasing onto new releases stays fast and predictable.

| Upstream File | Function | Hook Purpose |
|---|---|---|
| `src/engine/dice.ts` | `rollPool` | Uses queued action-die faces when tabletop overrides are enabled. |
| `src/engine/hunt.ts` | `drawTile` | Uses a queued Hunt-tile reference when it is present in the active pool. |
| `src/engine/hunt.ts` | `huntRoll` | Uses queued Hunt dice and re-roll faces when available. |
| `src/engine/combat.ts` | `rollHits` | Uses queued Combat dice and re-roll faces when available. |
| `src/engine/phases.ts` | `drawEventCards` | Draws a scanned card from the matching side/deck when it is in that deck. |
| `src/engine/handlers/index.ts` | `drawCard` | Draws a scanned card from the matching side/deck when it is in that deck. |
| `src/play/PlayPage.tsx` | `PlayPage` | Mounts the opt-in tabletop kiosk overlay with the local AI side, game view, legal actions, and submit handler. |
| `src/online/localClient.ts` | `commitAppliedAction` | Adds a blind-slot callout when an AI card is played or removed from hand. |
| `src/online/localClient.ts` | `applyLocalAction` | Queues turn-recovery and single-card mid-turn draw prompts for targeted resync. |
| `src/online/localClient.ts` | `resyncOpeningHand` | Resyncs opening or turn-recovery scans into the matching hands and persists the local save. |

Overrides are opt-in (`tabletopOverrideQueue.enabled` defaults to `false`). Start the
loopback scanner bridge with `npm run tabletop:bridge`. It accepts scanner events at
`POST /api/scan`, drains queued events at `GET /api/scans`, and reports health at
`GET /api/health`. The browser polls `/api/scans` once per second and synchronizes its
active guided prompt through `POST /api/prompt`; the scanner reads it from
`GET /api/prompt`. The opening-hand wizard guides AI Character, AI Strategy, human
Character, and human Strategy scans in order, then resyncs the local opening hand.
After each new turn, the same AI Character, AI Strategy, Free Peoples Character, and
Free Peoples Strategy scan order is queued and only those turn's
recovery draws are swapped into the hands. Mid-turn draws get a single side/deck
scan prompt and swap only the placeholder card added by that action.
Recover scans for cards discarded by the hand-limit choice are treated as stale,
not swapped back into the hand, and their queued overrides are pruned. Event-card
scan IDs are accepted only once per game; starting a new game resets that guard.
AI card names and ids remain hidden until an AI card is actually played, when its slot
callout is shown; unplayed AI cards stay opaque. Manual FP/AI draw scans, action dice,
Hunt rolls/tiles, and Combat dice remain available;
unmatched override queue entries are retained for a later matching engine call.
Physical Action and Combat dice can be toggled separately for humans and the AI;
both default to physical for humans and digital for the AI. Enabled roll prompts
collect the Action die faces or Combat d6 results. Action submissions replace the
current Action Dice pool (including Shadow's Hunt-box Eye count); Combat prompts pause
the triggering action, then replay it from its pre-action snapshot so the entered dice
are used in that battle immediately.

Before starting the webcam scanner, generate the local event-card crops and ORB index
from the app's card catalog with
`python scripts/crop_event_cards.py && python scanner/build_card_index.py`.
The card images and generated `scanner/data/orb_index.pkl` are local-only and
ignored by git.
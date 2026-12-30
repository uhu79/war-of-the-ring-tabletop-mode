# Tabletop Mode

Tabletop Mode is a hybrid physical-digital integration for *War of the Ring (2nd Edition)* (`johnchampaign/war-of-the-ring`). It allows players to play on a physical board with real miniatures, physical event cards, and real dice, while using the digital engine to enforce complex rules, track hidden information, manage state, and run the solo AI opponent.

---

## TL;DR — Quick Start

To get the card scanner and tabletop mode working, run these **2 commands**:

1. **Build the local card index** (one-time setup; crops event cards and generates `scanner/data/orb_index.pkl`):

   First time on Python? Install the dependencies first:
   `pip install pillow opencv-python numpy`
   (or `python -m pip install pillow opencv-python numpy`)

   Bash / PowerShell 7+:
   `python scripts/crop_event_cards.py && python scanner/build_card_index.py`

   Windows PowerShell 5.1 (&& isn't supported; use ;):
   `python scripts/crop_event_cards.py; python scanner/build_card_index.py`

2. **Launch all tabletop services** (concurrently starts the Vite web app on port 5173, the Node.js bridge on port 8765, and the Python webcam scanner on port 8766):
   ```bash
   npm run tabletop:all
   ```

**Key Info:**
- Open `http://localhost:5173` (Chrome/Edge recommended), start or resume a game vs the local AI, and click the **Tabletop** button in the bottom-left corner.
- The webcam scanner recognizes physical event cards using OpenCV and feeds scans into the bridge; hold cards steady under the camera when prompted.
- In blind AI draw mode, the camera preview hides card identity while showing the matching card back; in public mode, a live camera preview is displayed.

---

## 1. Overview & Architecture

Tabletop Mode decouples physical play from digital accounting through a lightweight bridge and modular kiosk UI:

```
┌─────────────────────────────────────────────────────────────┐
│                       Browser UI                            │
│  PlayPage.tsx ──► TabletopKioskOverlay.tsx (Mode B HUD)     │
│       │                  ▲                                  │
│       │                  │ WebSocket/CustomEvents           │
│       │            wotr-voice-confirm                       │
│       │            (Popups: Hunt, Notice, TurnSummary)      │
│       ▼                  │                                  │
│  useTabletopVoice.ts ────┤                                  │
│  parseVoiceCommand.ts    │                                  │
│  parseVoiceDice.ts       │                                  │
│                          ▼                                  │
│                 bridgeClient.ts                             │
└──────────────────────────┬──────────────────────────────────┘
                           │ HTTP (127.0.0.1:8765)
                           ▼
┌─────────────────────────────────────────────────────────────┐
│                 Bridge Server (Node.js)                     │
│  bridgeServer.ts                                            │
│  - GET  /api/health                                         │
│  - POST /api/scan    (receives scans from CV scanner)       │
│  - GET  /api/scans   (polled by browser client)             │
│  - GET  /api/prompt  (polled by CV scanner)                 │
│  - POST /api/prompt  (pushed by browser client)             │
│  - POST /api/reset   (clears used IDs, bumps resetSeq)      │
└──────────────────────────┬──────────────────────────────────┘
                           │ HTTP (127.0.0.1:8766)
                           ▼
┌─────────────────────────────────────────────────────────────┐
│                Webcam Scanner (Python)                      │
│  scanner/webcam_scanner.py                                  │
│  - OpenCV ORB feature matching against card index           │
│  - Serves JPEG snapshots on http://127.0.0.1:8766/snapshot  │
│    (GET /stream remains available for standalone debugging) │
│  - Synchronizes active prompt and resets from bridge        │
└─────────────────────────────────────────────────────────────┘
```

### Core Architecture Components

- **`TabletopKioskOverlay.tsx`**: The primary full-screen kiosk HUD. Mounts inside `PlayPage.tsx` when tabletop mode is active. Replaces the standard desktop UI with tactile action cards, high-contrast prompt banners, live scanner camera snapshot preview (polling `GET /snapshot`), top-bar status indicators, and modal settings.
- **`ModeBOverlay`**: Subcomponent of `TabletopKioskOverlay.tsx` that provides a streamlined, card-driven view of legal actions, action die filtering, fellowship management, hunt allocation, and ring usage tailored for large displays or touchscreens.
- **Bridge Server (`bridgeServer.ts`)**: Runs on `http://127.0.0.1:8765`. Accepts scan events from the Python scanner, buffers them for browser consumption, routes active tabletop prompts from the frontend to the scanner, and handles game resets.
- **Bridge Client (`bridgeClient.ts`)**: Polling loop in the browser that fetches scans from `GET /api/scans` every second, forwards active guided prompts to `POST /api/prompt`, and handles camera reset requests.
- **Webcam Scanner (`scanner/webcam_scanner.py`)**: Python process using OpenCV ORB feature detection to recognize physical cards. Serves single-frame JPEG snapshots on `http://127.0.0.1:8766/snapshot` polled by the kiosk overlay, while `GET /stream` remains available for standalone debugging.
- **Voice Pipeline**:
  - `useTabletopVoice.ts`: Web Speech API hook (`SpeechRecognition` / `webkitSpeechRecognition`) for continuous listening with auto-reconnect.
  - `parseVoiceDice.ts`: Tokenizer and parser for physical action dice faces and combat d6 numbers, supporting commands (`submit`, `clear`, `undo`).
  - `parseVoiceCommand.ts`: Multi-tier command matcher with text normalization, STT phonetic aliasing, and dynamic card-name matching.
- **Engine Isolation & Overrides (`overrides.ts`, `prompts.ts`)**:
  - Tabletop overrides are opt-in (`tabletopOverrideQueue.enabled`).
  - Queues manual inputs for Action dice, Combat rolls, Hunt tiles, and Event card draws.
  - `aiHandSlots`: Tracks blind card slots for the AI hand, ensuring the human player never sees AI cards until they are physically played.

---

## 2. Setup & Running

### Prerequisites

1. **Node.js 18+** & npm.
2. Python 3.10+ with pillow, opencv-python, numpy, and PyAudio/winsound (Windows) — install via `pip install pillow opencv-python numpy`.
3. A connected USB/integrated webcam pointing down at your card scanning area (holding the camera into your camera also works fine by the way).
4. Pre-built card index in `scanner/data/orb_index.pkl`:
   Bash / PowerShell 7+: `python scripts/crop_event_cards.py && python scanner/build_card_index.py`
   Windows PowerShell 5.1: `python scripts/crop_event_cards.py; python scanner/build_card_index.py`

### Running the Services

You can start all services together or individually:

#### Option A: All-in-One (Recommended)
```bash
npm run tabletop:all
```
This concurrently launches:
- `npm run dev` (Vite dev server at `http://localhost:5173`)
- `npm run tabletop:bridge` (Node.js bridge at `http://127.0.0.1:8765`)
- `cd scanner && python webcam_scanner.py --headless` (Scanner + MJPEG stream at `http://127.0.0.1:8766`)

#### Option B: Standalone Terminal Windows
1. **Frontend dev server**:
   ```bash
   npm run dev
   ```
2. **Tabletop Bridge**:
   ```bash
   npm run tabletop:bridge
   ```
3. **Webcam Scanner**:
   ```bash
   cd scanner
   python webcam_scanner.py
   ```
   *(Omit `--headless` if you want to inspect OpenCV's debug visualization window).*

### Enabling Tabletop Mode

1. Navigate to `http://localhost:5173` in a Chromium-based browser (Chrome or Edge).
2. Start or resume a game with the local AI.
3. Click the **Tabletop** floating pill button in the bottom-left corner of the screen.
4. To exit Tabletop Mode at any time, click **Exit Tabletop** in the top navigation bar.

---

## 3. Truth Gate & Opening Hand Flow

### Turn 1 Truth Gate

When a new game starts on Turn 1 with Tabletop Mode enabled:
1. The **Tabletop Truth Gate** modal appears:
   > *"New Game — Turn 1: Ready to draw and scan the opening Event cards."*
2. You can click **Start** or say `"start"` / `"begin"` (or click **Cancel** / say `"cancel"`).
3. Clicking **Start** initiates the opening hand scanning wizard, queueing 4 sequential steps:
   - Step 1/4: **Scan 1 AI Character Event card (blind)** (`ai_draw` mode)
   - Step 2/4: **Scan 1 AI Strategy Event card (blind)** (`ai_draw` mode)
   - Step 3/4: **Scan 1 Human Character Event card** (`public_play` mode)
   - Step 4/4: **Scan 1 Human Strategy Event card** (`public_play` mode)
4. Once all 4 cards are scanned, `resyncOpeningHand` automatically aligns digital hands with physical cards and saves local progress.

### Guided Card Scanning (`scan_card`)

During opening hand setup, turn recovery draws (Turn 2+), or mid-turn event draws:
- The UI presents a prompt showing deck type and current step (`Step 1/4`, etc.).
- An embedded camera snapshot preview is displayed by polling single-frame JPEG snapshots on `http://127.0.0.1:8766/snapshot` (with `GET /stream` remaining available for standalone browser debugging).
- **Card Back Preview**: The matching face-down event card back is displayed side-by-side next to the camera preview (using cached card art or a clean fallback with deck color and label), providing an immediate visual guide for which physical deck to draw from.
- **Duplicate Prevention**: The bridge tracks all scanned card IDs per game. If an already-scanned card is presented, the scanner beeps an error tone and the UI alerts with a dismissible duplicate warning.
- **Reset Cam (R)**: Pressing <kbd>R</kbd> or clicking **Reset Cam (R)** calls `/api/reset`, which increments `resetSeq` and clears used card IDs in both the bridge and scanner.
- **Blind AI Draws**: Scans for AI cards route IDs directly into the AI's private hand slots. Card names and art remain hidden from the human player.

![Guided Card Scanning](../../docs/screenshots/tabletop_scanner01.png)
*Guided blind card scanning wizard displaying the active draw prompt, camera view, and matching card-back reference.*

### AI Hand Slot Callouts (`ai_played_slot`)

When the AI plays or discards an Event card from hand:
- The kiosk pauses and displays a prompt:
  > *"AI played Slot #X (X from left) — &lt;Card Name&gt;."* or *"AI discarded Slot #X (X from left) — &lt;Card Name&gt;."*
- Options:
  - **Matches** (voice `"matches"` / `"yes"` / `"correct"`): Confirms the correct card was retrieved.
  - **Wrong Card — Fix** (voice `"wrong"` / `"wrong card"` / `"fix"`): Opens an immediate scan prompt to scan the card actually pulled from Slot #X, automatically swapping it.

### Physical Board Synchronization ("While You Waited")

When the opponent or AI finishes their turn, the kiosk presents a step-by-step checklist of all actions taken so the physical board state can be updated:
- Each move, attack, or muster is itemized with unit counts and origin/destination regions.
- Players can check off items individually as they move physical pieces on the tabletop, or use **Mark all & Continue** (or say `"continue"` / `"mark all"`).

![Physical Board Synchronization Checklist](../../docs/screenshots/tabletop_actionSync01.png)
*Physical board synchronization checklist showing AI actions to mirror on the tabletop board before taking your turn.*

### Physical Dice Entry (`roll_action_dice` & `roll_combat_dice`)

- **Physical Action Dice**: At the start of Action Resolution, an overlay prompt appears asking for rolled faces. Enter via voice (`"character, army, muster, event, hybrid, will"`), click buttons, or use speech shortcuts (`"submit"`, `"clear"`, `"undo"`).
- **Physical Combat Dice**: When combat begins, digital resolution pauses, prompts for the physical d6 results (`"5, 6, 2, 4"` or voice dictation), and replays the battle from the snapshot using the exact physical rolls.

![Physical Action Dice Entry](../../docs/screenshots/tabletop_diceroller01.png)
*Physical action dice entry overlay supporting hands-free voice dictation or button input for rolled dice faces.*

### Mode B Overlay & Map View Toggling

- **Mode B**: Full-screen kiosk layout displaying current phase, Fellowship status, Corruption, Elven Rings, Action Dice pool, and available actions.
- **Map View**: For spatial actions (army movement, attacks, character movement), switch to the interactive map by clicking **Open Map** or saying `"open map"`. Switch back via **Show Controls** or saying `"show controls"` / `"close map"` / `"back"`.
- Event cards can be played directly from hand in both Mode B and Map View.

![Mode B Action Resolution](../../docs/screenshots/tabletop_actionResolution01.png)
*Mode B kiosk overlay during Action Resolution displaying action dice, simple actions, hand cards, and ring conversions.*

![Map View Toggling and Targeting](../../docs/screenshots/tabletop_mapSync01.png)
*Contextual resolution prompt indicating when card choices or companion separations require targeting on the interactive map.*

---

## 4. Voice Control & Command Cheat Sheet

Tabletop Mode includes full hands-free voice control powered by the Web Speech API.

- **Microphone Toggle**: Click **🎤 Voice On / 🔇 Voice Off** in the top bar to toggle listening.
- **Heard Transcript Indicator**: The top bar displays the most recent recognized phrase in real time (e.g., `"muster"`).
- **Confirmation Popups (`wotr-voice-confirm`)**: Standard game popups (`HuntPopup`, `NoticePopup`, `TurnSummary`) listen for the `wotr-voice-confirm` event. Saying `"ok"`, `"continue"`, or `"done"` advances popups hands-free.

### Voice Command Summary

| Context | Spoken Phrase | Action Performed |
|---|---|---|
| **Anywhere** | `"open map"`, `"map"` | Switches to interactive map view |
| **Anywhere** | `"show controls"`, `"close map"`, `"back"` | Returns to Mode B kiosk overlay |
| **Popups (Hunt, Notice, Summary)** | `"ok"`, `"okay"`, `"continue"`, `"done"`, `"confirm"`, `"mark all"` | Dismisses notice or summary popup |
| **Truth Gate Intro** | `"start"`, `"begin"` | Starts Turn 1 opening hand wizard |
| **Truth Gate Intro** | `"cancel"` | Dismisses wizard |
| **Card Scan Prompt** | `"reset"`, `"reset cam"`, `"reset camera"` | Resets camera scanner and clears card IDs |
| **Card Scan Prompt** | `"cancel"` | Cancels active scan wizard |
| **AI Card Slot Confirmation** | `"matches"`, `"yes"`, `"correct"` | Confirms physical AI card matches slot |
| **AI Card Slot Confirmation** | `"wrong"`, `"wrong card"`, `"fix"` | Prompts scan to fix slot mismatch |
| **Action Dice Prompt** | `"character"`, `"army"`, `"muster"`, `"event"`, `"hybrid"`/`"army muster"`, `"will"`, `"eye"` | Inputs action die faces |
| **Action / Combat Dice** | `"submit"`, `"confirm"`, `"done"` | Submits entered dice results |
| **Action / Combat Dice** | `"clear"`, `"reset"` | Clears currently entered dice |
| **Action / Combat Dice** | `"undo"`, `"back"` | Removes the last entered die |
| **Fellowship Phase** | `"enter mordor"`, `"mordor"` | Declares Fellowship into Mordor |
| **Fellowship Phase** | `"end the fellowship phase"`, `"skip"`, `"skip fellowship"` | Skips/ends Fellowship phase |
| **Fellowship Guide** | `"<companion name>"`, `"make <name> the guide"` | Changes Fellowship Guide (e.g. `"gandalf"`, `"strider"`) |
| **Hunt Allocation** | `"allocate <0-6>"`, `"<0-6>"` | Allocates Shadow dice to the Hunt box |
| **Action Resolution** | `"move fellowship"`, `"move"` | Moves Fellowship |
| **Action Resolution** | `"hide fellowship"`, `"hide"` | Hides revealed Fellowship |
| **Action Resolution** | `"draw character"`, `"draw strategy"` | Draws event card from chosen deck |
| **Diplomacy** | `"advance <nation>"`, `"diplomacy <nation>"` | Advances nation on Political Track (e.g. `"advance rohan"`) |
| **Event Cards** | `"play <card name>"`, `"<card name>"`, `"play card <1-6>"` | Plays event card (works collapsed or in Map View) |
| **Card Hand Limit** | `"discard <card name>"`, `"discard card <1-6>"` | Discards selected card |
| **Elven Rings** | `"ring <face>"`, `"use ring <face>"` | Begins Elven Ring conversion from given die face |
| **Action Die Discard** | `"discard <face>"`, `"discard die"` | Discards an unused action die |
| **Pass** | `"pass"` | Passes action resolution turn |

### Phonetic STT Aliases & Normalization

Voice recognition automatically normalizes common Speech-to-Text misrecognitions:
- `master`, `mustard` ➔ `muster`
- `rowan` ➔ `rohan`
- `condor` ➔ `gondor`
- `dwarf`, `dwarfs` ➔ `dwarves`
- `elf` ➔ `elves`
- `and the fellowship phase`, `and fellowship`, `and phase` ➔ `end the fellowship phase`
- D6 homophones: `won` ➔ `1`, `to`/`too` ➔ `2`, `tree` ➔ `3`, `for` ➔ `4`, `sex` ➔ `6`

---

## 5. Devices (Camera & Audio) Settings

Access device settings by clicking the **⚙** gear icon in the kiosk header:

- **Persistence**: Selections are saved across browser reloads in `localStorage` under `wotr.tabletop.devices`.
- **Camera Selection**: Dropdown enumerates connected `videoinput` devices. Includes a **Reset Cam** button to clear scan tracking.
- **Microphone Selection & Live Meter**:
  - Dropdown lists `audioinput` devices.
  - **Test Mic**: Starts a live audio stream and visual VU bar displaying volume levels (0–100%).
  - **Browser Caveat**: The Web Speech API (`SpeechRecognition`) is governed by the browser and operating system defaults. In Chrome/Edge, `SpeechRecognition` always listens on the default Windows recording device. To change the recognition mic, change your default input in Windows Sound Settings.
- **Speaker Selection & Test Sound**:
  - Dropdown lists `audiooutput` devices.
  - **Test Sound**: Plays a two-tone chime (587 Hz ➔ 880 Hz). Uses `HTMLMediaElement.setSinkId` where supported to direct audio to the chosen output.
- **Physical Dice Config**: Checkboxes configure physical vs. digital dice separately for Human and AI players for both Action Dice and Combat Dice.

---

## 6. Upstream Hooks

All custom tabletop logic is isolated in `src/tabletop/`. Minimal hooks in upstream files delegate to tabletop functions when tabletop mode is enabled:

| Upstream File | Function | Hook Purpose |
|---|---|---|
| `src/engine/dice.ts` | `rollPool` | Uses queued action-die faces when tabletop overrides are enabled. |
| `src/engine/hunt.ts` | `drawTile` | Uses a queued Hunt-tile reference when it is present in the active pool. |
| `src/engine/hunt.ts` | `huntRoll` | Uses queued Hunt dice and re-roll faces when available. |
| `src/engine/combat.ts` | `rollHits` | Uses queued Combat dice and re-roll faces when available. |
| `src/engine/phases.ts` | `drawEventCards` | Draws a scanned card from the matching side/deck when it is in that deck. |
| `src/engine/handlers/index.ts` | `drawCard` | Draws a scanned card from the matching side/deck when it is in that deck. |
| `src/play/PlayPage.tsx` | `PlayPage` | Mounts the opt-in tabletop kiosk overlay with the local AI side, game view, legal actions, and submit handler. |
| `src/play/HuntPopup.tsx` | `HuntPopup` | Listens for `wotr-voice-confirm` event to dismiss hunt result popup via voice. |
| `src/play/NoticePopup.tsx` | `NoticePopup` | Listens for `wotr-voice-confirm` event to dismiss / continue notice popup via voice. |
| `src/play/TurnSummary.tsx` | `TurnSummary` | Listens for `wotr-voice-confirm` event to trigger mark all / continue via voice. |
| `src/online/localClient.ts` | `commitAppliedAction` | Adds a blind-slot callout when an AI card is played or removed from hand, records mid-turn/recovery draw swaps, and prunes/syncs `aiHandSlots`. |
| `src/online/localClient.ts` | `subscribePrompts` / `undo` | Flushes completed draw swaps before running AI turns and keeps `aiHandSlots` synced on prompt clear, resume, and undo. |
| `src/online/localClient.ts` | `resyncOpeningHand` | Resyncs opening, mid-turn, or turn-recovery scans into the matching hands and persists the local save. |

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
AI card names and ids remain hidden until an AI card is actually played or discarded, when its slot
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

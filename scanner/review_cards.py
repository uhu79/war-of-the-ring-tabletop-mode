import json
import mimetypes
import os
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, HTTPServer

DB_PATH = "data/cards_db.json"
HUNT_DB_PATH = "data/hunt_tiles_db.json"
HOST = "127.0.0.1"
PORT = 8765
LATEST_SCAN = {"seq": 0, "id": None, "score": 0}

HTML_PAGE = r"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>WotR 2E Card Review (110 Cards)</title>
<style>
  * { box-sizing: border-box; font-family: system-ui, sans-serif; }
  body { margin: 0; background: #1e1e1e; color: #e6e6e6; height: 100vh; display: flex; flex-direction: column; }
  header {
    padding: 10px 16px; background: #2a2a2a; border-bottom: 1px solid #3c3c3c;
    display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
  }
  header button, .actions button {
    background: #3a3a3a; color: #fff; border: 1px solid #555; padding: 6px 12px;
    border-radius: 4px; cursor: pointer; font-size: 14px;
  }
  header button:hover, .actions button:hover { background: #4a4a4a; }
  button.primary { background: #2563eb; border-color: #3b82f6; }
  button.primary:hover { background: #1d4ed8; }
  button.ok { background: #15803d; border-color: #22c55e; }
  button.flag { background: #b45309; border-color: #f59e0b; }
  .stats { margin-left: auto; font-size: 13px; color: #bbb; }
  main { flex: 1; display: grid; grid-template-columns: 40% 60%; overflow: hidden; }
  .left {
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    padding: 16px; background: #141414; border-right: 1px solid #3c3c3c; overflow: auto;
  }
  .left img { max-width: 100%; max-height: 82vh; border-radius: 8px; box-shadow: 0 4px 20px rgba(0,0,0,0.6); }
  .right { padding: 16px 20px; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; }
  .meta { font-size: 13px; color: #aaa; display: flex; gap: 14px; flex-wrap: wrap; align-items: center; }
  .badge { padding: 2px 8px; border-radius: 10px; font-weight: 600; font-size: 12px; }
  .badge.approved { background: #14532d; color: #86efac; }
  .badge.flagged { background: #78350f; color: #fcd34d; }
  .badge.pending { background: #3f3f46; color: #d4d4d8; }
  label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #bbb; }
  input, textarea, select {
    background: #2b2b2b; color: #f1f1f1; border: 1px solid #4a4a4a; border-radius: 4px;
    padding: 7px 9px; font-size: 14px; width: 100%;
  }
  textarea { resize: vertical; min-height: 70px; line-height: 1.4; }
  .row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .row3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 10px; }
  .hunt-box {
    border: 1px solid #3c3c3c; background: #252525; border-radius: 6px; padding: 10px;
    display: flex; flex-direction: column; gap: 8px;
  }
  .hunt-preview { display: flex; align-items: center; gap: 10px; font-size: 12px; color: #ccc; }
  .hunt-preview img { width: 48px; height: 48px; border-radius: 4px; border: 1px solid #555; }
  .actions { display: flex; gap: 8px; margin-top: 6px; align-items: center; flex-wrap: wrap; }
  #toast { font-size: 13px; color: #86efac; margin-left: 6px; }
</style>
</head>
<body>
<header>
  <button onclick="go(-1)">&larr; Prev</button>
  <button onclick="go(1)">Next &rarr;</button>
  <button onclick="nextPending()">Next Pending</button>
  <select id="jump" onchange="idx = parseInt(this.value); render();"></select>
  <select id="filter" onchange="applyFilter()">
    <option value="all">Filter: All</option>
    <option value="pending">Pending only</option>
    <option value="flagged">Flagged only</option>
    <option value="approved">Approved only</option>
    <option value="hunt">Special Hunt Cards only</option>
  </select>
  <div class="stats" id="stats"></div>
</header>
<main>
  <div class="left">
    <img id="cardImg" src="" alt="Card image">
  </div>
  <div class="right">
    <div class="meta" id="meta"></div>
    <div id="formFields"></div>
    <label>
      Review Feedback / Notes
      <textarea id="reviewNotes" placeholder="Optional notes about typos, icons, edge cases..."></textarea>
    </label>
    <div class="actions">
      <button class="primary" onclick="save('')">Save Changes</button>
      <button class="ok" onclick="save('approved', true)">Save &amp; Approve &rarr;</button>
      <button class="flag" onclick="save('flagged', false)">Save &amp; Flag</button>
      <span id="toast"></span>
    </div>
  </div>
</main>

<script>
let allCards = [];
let huntTiles = [];
let viewCards = [];
let idx = 0;
let lastScanSeq = 0;

async function pollScan() {
  try {
    const res = await fetch('/api/latest_scan');
    const data = await res.json();
    if (data.seq > lastScanSeq && data.id !== null) {
      lastScanSeq = data.seq;
      const targetIdx = viewCards.findIndex(c => c.id === data.id);
      if (targetIdx !== -1 && targetIdx !== idx) {
        idx = targetIdx;
        render();
        document.getElementById('toast').textContent =
          `Scanned #${data.id} (matches: ${data.score})`;
      } else if (targetIdx === -1) {
        // Switch filter to All if the scanned card is currently filtered out
        document.getElementById('filter').value = 'all';
        applyFilter();
        const allIdx = viewCards.findIndex(c => c.id === data.id);
        if (allIdx !== -1) {
          idx = allIdx;
          render();
          document.getElementById('toast').textContent =
            `Scanned #${data.id} (matches: ${data.score})`;
        }
      }
    }
  } catch (_) {}
}

setInterval(pollScan, 350);

async function init() {
  const [cRes, hRes] = await Promise.all([
    fetch('/api/cards'),
    fetch('/api/hunt_tiles'),
  ]);
  allCards = await cRes.json();
  huntTiles = await hRes.json();
  applyFilter();
}

function applyFilter() {
  const f = document.getElementById('filter').value;
  viewCards = allCards.filter(c => {
    const st = c.review_status || 'pending';
    if (f === 'all') return true;
    if (f === 'hunt') return c.extracted && (c.extracted.hunt_tile_color || c.extracted.hunt_tile_id);
    return st === f;
  });
  idx = 0;
  rebuildJump();
  render();
}

function rebuildJump() {
  const sel = document.getElementById('jump');
  sel.innerHTML = '';
  viewCards.forEach((c, i) => {
    const opt = document.createElement('option');
    opt.value = i;
    const mark = c.review_status === 'approved' ? '✓ ' : (c.review_status === 'flagged' ? '⚑ ' : '• ');
    opt.textContent = `${mark}#${c.id} ${c.name}`;
    sel.appendChild(opt);
  });
}

function updateStats() {
  const ok = allCards.filter(c => c.review_status === 'approved').length;
  const fl = allCards.filter(c => c.review_status === 'flagged').length;
  const pe = allCards.length - ok - fl;
  document.getElementById('stats').textContent =
    `Total: ${allCards.length} | ✓ ${ok} | ⚑ ${fl} | Pending: ${pe}`;
}

function esc(v) {
  return v === null || v === undefined ? '' : String(v);
}

function fieldInput(id, label, value, multiline = false) {
  const wrap = document.createElement('label');
  wrap.textContent = label;
  const el = document.createElement(multiline ? 'textarea' : 'input');
  el.id = id;
  el.value = esc(value);
  wrap.appendChild(el);
  return wrap;
}

function fieldSelect(id, label, options, value) {
  const wrap = document.createElement('label');
  wrap.textContent = label;
  const el = document.createElement('select');
  el.id = id;
  options.forEach(([optVal, optLabel]) => {
    const opt = document.createElement('option');
    opt.value = optVal;
    opt.textContent = optLabel;
    if (esc(value) === optVal) opt.selected = true;
    el.appendChild(opt);
  });
  wrap.appendChild(el);
  return wrap;
}

function renderHuntPreview(tileIdVal) {
  const box = document.getElementById('huntPreview');
  if (!box) return;
  const tid = parseInt(tileIdVal, 10);
  const ht = huntTiles.find(t => t.id === tid);
  if (!ht) {
    box.innerHTML = '<span>No linked Hunt tile</span>';
    return;
  }
  const valStr = ht.value_type === 'number' ? ht.value : ht.value_type;
  box.innerHTML =
    `<img src="/${ht.file.replace(/\\/g, '/')}" alt="Hunt tile">` +
    `<span>Tile #${ht.id} · <strong>${ht.color}</strong> · value: <strong>${valStr}</strong>` +
    ` · reveal: ${ht.reveal} · stop: ${ht.stop}</span>`;
}

function render() {
  updateStats();
  if (viewCards.length === 0) {
    document.getElementById('cardImg').src = '';
    document.getElementById('meta').textContent = 'No cards match current filter.';
    document.getElementById('formFields').innerHTML = '';
    return;
  }
  if (idx < 0) idx = 0;
  if (idx >= viewCards.length) idx = viewCards.length - 1;
  document.getElementById('jump').value = idx;

  const c = viewCards[idx];
  const ext = c.extracted || {};
  const st = c.review_status || 'pending';

  document.getElementById('cardImg').src = '/' + c.file.replace(/\\/g, '/');
  const deckNum = ext.deck_number != null ? ` #${ext.deck_number}/24` : '';
  document.getElementById('meta').innerHTML =
    `<span><strong>ID:</strong> ${c.id}</span>` +
    `<span><strong>Type:</strong> ${c.card_type}</span>` +
    `<span><strong>Side:</strong> ${c.side}</span>` +
    `<span><strong>Deck:</strong> ${c.deck}${deckNum}</span>` +
    `<span class="badge ${st}">${st.toUpperCase()}</span>` +
    `<span>(${idx + 1}/${viewCards.length})</span>`;

  const container = document.getElementById('formFields');
  container.innerHTML = '';

  if (c.card_type === 'Event') {
    const r1 = document.createElement('div'); r1.className = 'row3';
    r1.appendChild(fieldInput('f_title', 'Title', ext.title));
    r1.appendChild(fieldSelect('f_event_type', 'Event Type', [
      ['Character', 'Character'],
      ['Army', 'Army'],
      ['Muster', 'Muster'],
    ], ext.event_type));
    const eventIconOptions = [
      ['', 'None'],
      ['Character', 'Character'],
      ['Army', 'Army'],
      ['Muster', 'Muster'],
    ];
    if (ext.event_icon != null && !eventIconOptions.some(([value]) => value === ext.event_icon)) {
      eventIconOptions.push([ext.event_icon, `Unrecognized current value: ${ext.event_icon}`]);
    }
    r1.appendChild(fieldSelect('f_event_icon', 'Event Icon', eventIconOptions, ext.event_icon || ''));
    r1.appendChild(fieldSelect('f_faction_icon', 'Faction Icon (small black icon)', [
      ['', 'None'],
      ['Gondor', 'Gondor (tree)'],
      ['Rohan', 'Rohan (horsehead)'],
      ['Witch-king', 'Witch-king (eye)'],
      ['Saruman & Allies', 'Saruman & Allies (diamond)'],
    ], ext.faction_icon || ''));
    container.appendChild(r1);

    container.appendChild(fieldInput('f_play_req', 'Play Requirement (blank = null)', ext.play_requirement));
    container.appendChild(fieldInput('f_event_text', 'Event Text', ext.event_text, true));
    container.appendChild(fieldInput('f_event_discard', 'Event Discard Condition (italic, blank = null)', ext.event_discard, true));

    // Special Hunt Tile section
    const hBox = document.createElement('div'); hBox.className = 'hunt-box';
    const hr = document.createElement('div'); hr.className = 'row3';
    hr.appendChild(fieldSelect('f_hunt_color', 'Hunt Tile Color', [
      ['', 'None'],
      ['blue', 'blue (FP special)'],
      ['red', 'red (Shadow special)'],
    ], ext.hunt_tile_color || ''));
    hr.appendChild(fieldInput('f_hunt_value', 'Hunt Tile Value', ext.hunt_tile_value));
    const tileOpts = [['', 'None']];
    huntTiles.filter(t => t.source_group === 'special_reserve').forEach(t => {
      const lbl = `#${t.id} (${t.color}, ${t.value_type === 'number' ? t.value : t.value_type})`;
      tileOpts.push([String(t.id), lbl]);
    });
    const htSelWrap = fieldSelect('f_hunt_id', 'Linked Hunt Tile ID', tileOpts, ext.hunt_tile_id || '');
    hr.appendChild(htSelWrap);
    hBox.appendChild(hr);
    const preview = document.createElement('div');
    preview.id = 'huntPreview';
    preview.className = 'hunt-preview';
    hBox.appendChild(preview);
    container.appendChild(hBox);
    document.getElementById('f_hunt_id').addEventListener('change', e => renderHuntPreview(e.target.value));
    renderHuntPreview(ext.hunt_tile_id);

    const r2 = document.createElement('div'); r2.className = 'row';
    r2.appendChild(fieldInput('f_combat_title', 'Combat Title', ext.combat_title));
    const initLabel = ext.combat_initiative_range
      ? `Combat Initiative (0-7; TTS range: ${ext.combat_initiative_range})`
      : 'Combat Initiative (0-7, blank = null)';
    r2.appendChild(fieldInput('f_combat_init', initLabel, ext.combat_initiative));
    container.appendChild(r2);

    container.appendChild(fieldInput('f_combat_req', 'Combat Requirement (blank = null)', ext.combat_requirement));
    container.appendChild(fieldInput('f_combat_text', 'Combat Text', ext.combat_text, true));

  } else {
    container.appendChild(fieldInput('f_name', 'Name', ext.name));
    const r1 = document.createElement('div'); r1.className = 'row3';
    r1.appendChild(fieldInput('f_level', 'Level (int, blank = null)', ext.level));
    r1.appendChild(fieldInput('f_leadership', 'Leadership (int, blank = null)', ext.leadership));
    r1.appendChild(fieldInput('f_dice_bonus', 'Action Dice Bonus (0 or 1)', ext.action_dice_bonus));
    container.appendChild(r1);
    container.appendChild(fieldSelect('f_nation', 'Nation', [
      ['', 'None'],
      ['Free Peoples', 'Free Peoples'],
      ['Dwarves', 'Dwarves'],
      ['Elves', 'Elves'],
      ['Gondor', 'Gondor'],
      ['The North', 'The North'],
      ['Rohan', 'Rohan'],
      ['Isengard', 'Isengard'],
      ['Sauron', 'Sauron'],
      ['Southrons & Easterlings', 'Southrons & Easterlings'],
    ], ext.nation));
    container.appendChild(fieldInput('f_abilities', 'Abilities Text', ext.abilities_text, true));
  }

  document.getElementById('reviewNotes').value = esc(c.review_notes);
  document.getElementById('toast').textContent = '';
}

function go(delta) { idx += delta; render(); }

function nextPending() {
  for (let i = idx + 1; i < viewCards.length; i++) {
    if ((viewCards[i].review_status || 'pending') === 'pending') { idx = i; render(); return; }
  }
  for (let i = 0; i < viewCards.length; i++) {
    if ((viewCards[i].review_status || 'pending') === 'pending') { idx = i; render(); return; }
  }
}

function orNull(id) {
  const v = document.getElementById(id).value.trim();
  return v === '' ? null : v;
}

function intOrNull(id) {
  const v = document.getElementById(id).value.trim();
  if (v === '') return null;
  const n = parseInt(v, 10);
  if (isNaN(n)) {
    alert(`Invalid integer in ${id}: "${v}"`);
    throw new Error('Invalid int');
  }
  return n;
}

function intInRangeOrNull(id, min, max) {
  const v = document.getElementById(id).value.trim();
  if (v === '') return null;
  if (!/^\d+$/.test(v)) {
    alert(`Invalid integer in ${id}: "${v}"`);
    throw new Error('Invalid int');
  }
  const n = Number(v);
  if (n < min || n > max) {
    alert(`${id} must be from ${min} to ${max}, or blank.`);
    throw new Error('Integer out of range');
  }
  return n;
}

async function save(status, advance = false) {
  if (!viewCards.length) return;
  const c = viewCards[idx];
  const ext = Object.assign({}, c.extracted || {});

  if (c.card_type === 'Event') {
    ext.title = document.getElementById('f_title').value.trim();
    ext.event_type = document.getElementById('f_event_type').value;
    ext.event_icon = orNull('f_event_icon');
    ext.faction_icon = orNull('f_faction_icon');
    ext.play_requirement = orNull('f_play_req');
    ext.event_text = document.getElementById('f_event_text').value.trim();
    ext.hunt_tile_color = orNull('f_hunt_color');
    ext.hunt_tile_value = orNull('f_hunt_value');
    ext.hunt_tile_id = intOrNull('f_hunt_id');
    ext.combat_title = document.getElementById('f_combat_title').value.trim();
    ext.combat_initiative = intInRangeOrNull('f_combat_init', 0, 7);
    ext.combat_requirement = orNull('f_combat_req');
    ext.combat_text = document.getElementById('f_combat_text').value.trim();
    ext.event_discard = orNull('f_event_discard');
  } else {
    ext.name = document.getElementById('f_name').value.trim();
    ext.level = intOrNull('f_level');
    ext.leadership = intOrNull('f_leadership');
    ext.action_dice_bonus = intOrNull('f_dice_bonus');
    ext.nation = orNull('f_nation');
    ext.abilities_text = document.getElementById('f_abilities').value.trim();
  }

  const payload = {
    id: c.id,
    extracted: ext,
    review_status: status || c.review_status || 'pending',
    review_notes: orNull('reviewNotes'),
  };

  const res = await fetch('/api/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (res.ok) {
    c.extracted = ext;
    c.review_status = payload.review_status;
    c.review_notes = payload.review_notes;
    rebuildJump();
    document.getElementById('toast').textContent = 'Saved!';
    if (advance && idx < viewCards.length - 1) {
      idx++;
      render();
    } else {
      updateStats();
    }
  } else {
    alert('Save failed: ' + await res.text());
  }
}

document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
  if (e.key === 'ArrowLeft') go(-1);
  if (e.key === 'ArrowRight') go(1);
});

init();
</script>
</body>
</html>
"""


def load_json(path, default):
    if not os.path.exists(path):
        return default
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def save_cards(cards):
    with open(DB_PATH, "w", encoding="utf-8") as f:
        json.dump(cards, f, indent=2, ensure_ascii=False)


def is_valid_combat_initiative(value):
    return value is None or (type(value) is int and 0 <= value <= 7)


class ReviewHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def do_GET(self):
        path = urllib.parse.unquote(self.path.split("?", 1)[0])
        if path == "/":
            data = HTML_PAGE.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        if path == "/api/cards":
            data = json.dumps(load_json(DB_PATH, []), ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        if path == "/api/hunt_tiles":
            data = json.dumps(load_json(HUNT_DB_PATH, []), ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        if path == "/api/latest_scan":
                    data = json.dumps(LATEST_SCAN).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return

        rel = path.lstrip("/")
        if (rel.startswith("cards_base_110/") or rel.startswith("hunt_tiles_base_24/")) and os.path.isfile(rel):
            ctype, _ = mimetypes.guess_type(rel)
            with open(rel, "rb") as f:
                data = f.read()
            self.send_response(200)
            self.send_header("Content-Type", ctype or "application/octet-stream")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        self.send_error(404)

    def do_POST(self):
        if self.path == "/api/latest_scan":
                    length = int(self.headers.get("Content-Length", 0))
                    payload = json.loads(self.rfile.read(length).decode("utf-8"))
                    LATEST_SCAN["seq"] += 1
                    LATEST_SCAN["id"] = payload.get("id")
                    LATEST_SCAN["score"] = payload.get("score", 0)
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"ok": true}')
                    return

        if self.path != "/api/save":
            self.send_error(404)
            return

        length = int(self.headers.get("Content-Length", 0))
        payload = json.loads(self.rfile.read(length).decode("utf-8"))

        cards = load_json(DB_PATH, [])
        extracted = payload.get("extracted")
        if not isinstance(extracted, dict):
            self.send_error(400, "Extracted data must be an object")
            return

        for c in cards:
            if c["id"] == payload["id"]:
                if c["card_type"] == "Event" and (
                    "combat_initiative" not in extracted
                    or not is_valid_combat_initiative(extracted["combat_initiative"])
                ):
                    self.send_error(400, "Combat initiative must be an integer from 0 to 7 or null")
                    return

                c["extracted"] = extracted
                c["review_status"] = payload["review_status"]
                c["review_notes"] = payload["review_notes"]
                break
        else:
            self.send_error(404, "Card ID not found")
            return

        save_cards(cards)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"ok": true}')


if __name__ == "__main__":
    url = f"http://{HOST}:{PORT}/"
    print(f"Starting card review server at {url} (Ctrl+C to stop)")
    webbrowser.open(url)
    HTTPServer((HOST, PORT), ReviewHandler).serve_forever()
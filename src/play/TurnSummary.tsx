// "While your opponent played…" — when control returns to you, a dismissable
// summary of everything that happened since you last had control (the opponent's
// actions and their public consequences). Uses the redacted turn log (public
// entries + your own side-tagged ones), so it never leaks hidden info. Best suited
// to async PvP (you return once and catch up); in rapid vs-AI/hotseat play it pops
// each time the AI acts — easy to dismiss.
import { useEffect, useState } from 'react';
import type { GameState, Side } from '../engine/types';
import { FACE } from './DiceTray';
import { prettify } from './names';
import { CardZoom } from './HandStrip';

const KIND_COLOR: Record<string, string> = {
  combat: '#e6857f', army: '#d8cfa8', muster: '#9cc77a', hunt: '#e6a3d0',
  fellowship: '#e6b85a', event: '#9fb6e6', politics: '#cbb',
};

/** Small chip for the action die a logged step spent (so "which die" is visible). */
function DieChip({ face }: { face: string }) {
  const f = FACE[face] ?? { label: face, bg: '#555' };
  return <span style={{ background: f.bg, color: '#fff', borderRadius: 4, padding: '1px 6px', fontSize: 11, fontWeight: 700, flexShrink: 0, alignSelf: 'center' }}>{f.label}</span>;
}

export function TurnSummary({ view, yourTurn, you, onOpenLog, hold }: { view: GameState; yourTurn: boolean; you: Side | null; onOpenLog?: () => void; hold?: boolean }) {
  const [dismissed, setDismissed] = useState(-1);
  // A logged card play the player tapped to enlarge — so they can read the card the
  // opponent (or AI) just played, including its "Play if…" legality, full-screen.
  const [zoom, setZoom] = useState<string | null>(null);
  const [checked, setChecked] = useState<Set<number>>(new Set());
  // The client marks where the events the viewer didn't cause begin (oppLogStart).
  const start = (view as unknown as { oppLogStart?: number }).oppLogStart;
  const items = (typeof start === 'number' && view.log.length > start) ? view.log.slice(start) : [];

  const opp: Side | null = you === 'fp' ? 'shadow' : you === 'shadow' ? 'fp' : null;
  // Only the entries the OPPONENT actually caused count as "actions they took".
  // Entries with no actor are the game's own bookkeeping (the Action roll, the
  // Fellowship-phase transitions, an on-table card falling off) — they belong in
  // the log, not in a modal announcing what the opponent did. Popping "Shadow took
  // 1 action" for the dice roll alone read as the Shadow having stolen the first
  // action of the round (player report, after entering Mordor).
  const oppActions = opp ? items.filter((e) => e.actor === opp) : items;
  // Show only on the viewer's turn, once per new block, never over a live decision,
  // and never on top of a result popup the player hasn't acknowledged yet (`hold`).
  // A block is known by its first entry's `seq`, not by where it starts: once the log
  // reaches its cap every block starts at much the same index, so a dismissed one hid
  // all the ones after it.
  const block = items[0]?.seq ?? -1;

  useEffect(() => {
    setChecked(new Set());
  }, [block]);

  const isShowing = yourTurn && oppActions.length > 0 && block !== dismissed && !view.pendingChoice && !view.pendingCombat && !hold;
  const dismiss = () => setDismissed(block);
  const allChecked = items.length === 0 || items.every((_, idx) => checked.has(idx));
  const canMarkAll = isShowing && !allChecked;

  const handleMarkAll = () => {
    setChecked(new Set(items.map((_, idx) => idx)));
    dismiss();
  };

  useEffect(() => {
    const onConfirm = () => {
      if (canMarkAll) {
        handleMarkAll();
      }
    };
    window.addEventListener('wotr-voice-confirm', onConfirm);
    return () => window.removeEventListener('wotr-voice-confirm', onConfirm);
  }, [canMarkAll, items, block]);

  if (!isShowing) return null;
  const oppName = you === 'fp' ? 'Shadow' : you === 'shadow' ? 'Free Peoples' : 'the opponent';
  // A battle you started can finish without needing you again — the opponent picks
  // their card, the dice fall, casualties are forced — and you next get control after
  // the opponent's own following Action. All of that arrives in one block, and putting
  // it under "what Free Peoples did" credited them with the end of YOUR battle (player
  // report 3p375d3z0c1p3l57). The opponent's Action starts at their first entry that
  // spends a die; a lead-in before it that is combat or yours is your Action, finishing.
  // (Their answers inside your battle carry YOUR Action's die — the engine tags the
  // choices an Action raises with its die — so combat lines never start their Action.)
  const k = opp ? items.findIndex((e) => e.actor === opp && e.die && e.kind !== 'combat') : -1;
  const lead = k === -1 ? items : items.slice(0, k);
  // (The Hunt that a Fellowship move triggers is the Free Peoples' Action too.)
  const ownTail = lead.some((e) => e.kind === 'combat' || (you && e.actor === you) || (you === 'fp' && e.kind === 'hunt')) ? lead : [];
  const theirs = items.slice(ownTail.length);

  const toggleCheck = (idx: number) => {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const row = (e: (typeof items)[number], i: number) => {
    const isChecked = checked.has(i);
    return (
      <li
        key={i}
        onClick={() => toggleCheck(i)}
        style={{
          fontSize: 15,
          padding: '8px 10px',
          borderBottom: '1px solid #2a2418',
          display: 'flex',
          gap: 10,
          alignItems: 'center',
          cursor: 'pointer',
          background: isChecked ? 'rgba(90, 74, 42, 0.25)' : 'transparent',
          borderRadius: 6,
          userSelect: 'none',
        }}
      >
        <input
          type="checkbox"
          checked={isChecked}
          onChange={() => toggleCheck(i)}
          onClick={(ev) => ev.stopPropagation()}
          style={{ width: 18, height: 18, cursor: 'pointer', accentColor: '#d49b4c', flexShrink: 0 }}
        />
        <span style={{
          flexShrink: 0,
          fontSize: 10,
          fontWeight: 700,
          textTransform: 'uppercase',
          color: KIND_COLOR[e.kind] ?? '#998',
          width: 62,
        }}>
          {e.kind}
        </span>
        {e.die && <DieChip face={e.die} />}
        <span style={{
          flex: 1,
          lineHeight: 1.4,
          color: isChecked ? '#aaa' : '#f0e9d8',
          textDecoration: isChecked ? 'line-through' : 'none',
        }}>
          {prettify(e.msg, e.actor)}
        </span>
        {/* If this entry was a card play, let the player enlarge that card to read
            its effect and "Play if…" legality (card plays are open information). */}
        {e.card && (
          <button
            style={viewCardBtn}
            onClick={(ev) => {
              ev.stopPropagation();
              setZoom(e.card!);
            }}
            title="View this card"
          >
            🔍 card
          </button>
        )}
      </li>
    );
  };

  return (
    <>
      <div style={backdrop} onClick={allChecked ? dismiss : undefined}>
        <div style={card} onClick={(e) => e.stopPropagation()}>
          <div style={{ fontSize: 16, color: '#e6b85a', fontVariant: 'small-caps', letterSpacing: 1.5, marginBottom: 12, fontWeight: 700 }}>
            {ownTail.length ? 'WHILE YOU WAITED' : `WHILE YOU WAITED — WHAT ${oppName.toUpperCase()} DID`}
          </div>
          <div style={{ maxHeight: '55vh', overflowY: 'auto', textAlign: 'left' }}>
            {ownTail.length > 0 && <>
              <div style={subhead}>The rest of your Action</div>
              <ul style={list}>{ownTail.map(row)}</ul>
              {theirs.length > 0 && <div style={{ ...subhead, marginTop: 10 }}>Then {oppName}</div>}
            </>}
            <ul style={list}>{theirs.map((e, i) => row(e, ownTail.length + i))}</ul>
          </div>
          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 16, alignItems: 'center' }}>
            {/* "Skip the middleman and just bring up the log" (player report) — jump
                straight to the full game log from the recap. */}
            {onOpenLog && (
              <button
                style={{ ...btn, marginTop: 0, marginLeft: 0 }}
                onClick={() => { dismiss(); onOpenLog(); }}
              >
                📜 Full log
              </button>
            )}
            {canMarkAll && (
              <button
                style={{
                  ...btn,
                  marginTop: 0,
                  marginLeft: 0,
                  background: '#2c261e',
                  borderColor: '#88744a',
                  color: '#e6c88a',
                  fontSize: 13,
                  padding: '7px 14px',
                }}
                onClick={handleMarkAll}
              >
                Mark all & Continue
              </button>
            )}
            <button
              style={{
                ...btn,
                marginTop: 0,
                marginLeft: 0,
                opacity: allChecked ? 1 : 0.45,
                cursor: allChecked ? 'pointer' : 'not-allowed',
                background: allChecked ? '#5a4a2a' : '#2a241b',
                borderColor: allChecked ? '#d49b4c' : '#554',
                color: allChecked ? '#fff' : '#888',
                fontWeight: 700,
              }}
              disabled={!allChecked}
              onClick={allChecked ? dismiss : undefined}
            >
              Continue
            </button>
          </div>
        </div>
      </div>
      {/* Rendered outside the recap backdrop so closing the enlarged card doesn't also
          dismiss the recap (the zoom has its own click-to-close backdrop). */}
      {zoom && <CardZoom id={zoom} onClose={() => setZoom(null)} />}
    </>
  );
}

const subhead: React.CSSProperties = { fontSize: 12, color: '#ffe4a8', textTransform: 'uppercase', letterSpacing: 0.8, fontWeight: 700, margin: '8px 0 4px' };
const list: React.CSSProperties = { listStyle: 'none', margin: 0, padding: 0 };
const viewCardBtn: React.CSSProperties = { flexShrink: 0, alignSelf: 'center', fontSize: 12, padding: '3px 8px', background: '#2e2a1f', color: '#d8cfa8', border: '1px solid #5a4a2a', borderRadius: 4, cursor: 'pointer', whiteSpace: 'nowrap' };
// Dimmed like every other click-outside-to-dismiss dialog: the layer swallows the
// click that closes it, and the dimming is what tells the player so. (An undimmed
// recap was tried and reverted as inconsistent — player report 52480o0f4f1e242r.)
const backdrop: React.CSSProperties = { position: 'fixed', inset: 0, background: 'rgba(8,6,3,0.62)', display: 'grid', placeItems: 'center', zIndex: 56 };
const card: React.CSSProperties = { background: '#1c1710', color: '#eee', fontFamily: 'system-ui', padding: '22px 26px', borderRadius: 14, border: '2px solid #90753c', minWidth: 400, maxWidth: 680, width: '92%', boxShadow: '0 16px 48px #000c' };
const btn: React.CSSProperties = { padding: '9px 20px', background: '#3a3326', color: '#f0e9d8', border: '1px solid #6a5', borderRadius: 6, cursor: 'pointer', fontSize: 14 };

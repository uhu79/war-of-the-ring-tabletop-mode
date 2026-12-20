// Informational popup for transient game notices (e.g. a Companion rousing a Nation
// to war). The engine records notices in state.notices, each with an incrementing
// seq; PlayPage tracks the highest seq shown (so the opponent's recap can wait for
// this to be acknowledged) and each notice pops exactly once. Waits until no
// decision is pending so it never sits over a choice modal.
import { useEffect, useState } from 'react';
import type { GameState } from '../engine/types';
import { CDie } from './combatDice';

/** Is there a notice the player hasn't clicked through yet? */
/** The questions a card's roll leads straight into — which units fall, where the Nazgûl
 *  fly, where the Army retreats. Their roll is shown WITH the question instead (see
 *  PlayPage rollContext), so the popup waits for those. */
export const ROLL_QUESTIONS = new Set(['eventCasualties', 'eaglesRefuge', 'cardRetreat']);
/** A notice waits only for a battle in progress or the question its own roll leads
 *  into — not for an unrelated prompt such as the next turn's discard, which used to
 *  push the result behind the next decision (player report 184z1h4c0v086i62). The Hunt
 *  popup works the same way. */
export const noticePending = (view: GameState, seen: number): boolean =>
  (view.notices ?? []).some((n) => n.seq > seen) && !view.pendingCombat
  && !(view.pendingChoice && ROLL_QUESTIONS.has(view.pendingChoice.kind));

export function NoticePopup({ view, seen, onSeen }: { view: GameState; seen: number; onSeen: (seq: number) => void }) {
  const notices = view.notices ?? [];
  const fresh = notices.filter((n) => n.seq > seen);
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const pending = noticePending(view, seen);

  const maxSeq = fresh.length > 0 ? Math.max(...fresh.map((n) => n.seq)) : -1;
  const dismiss = () => onSeen(maxSeq);
  // Each notice carries its own heading; the popup used to hardcode "A Nation is
  // Roused", so Athelas's healing roll announced itself as a nation going to war
  // (player report 1q205c2371642z0l). Mixed batches — and pre-title saved games —
  // fall back to a neutral heading.
  const titles = new Set(fresh.map((n) => n.title ?? ''));
  const heading = titles.size === 1 ? ([...titles][0] || 'Take Note') : 'Take Note';

  const toggleCheck = (seq: number) => {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });
  };

  const allChecked = fresh.every((n) => checked.has(n.seq));
  const canMarkAll = pending && !allChecked && fresh.length > 1;

  const handleMarkAll = () => {
    setChecked(new Set(fresh.map((n) => n.seq)));
    dismiss();
  };

  useEffect(() => {
    const onConfirm = () => {
      if (pending) {
        if (!allChecked && fresh.length > 1) {
          handleMarkAll();
        } else if (fresh.length === 1 || allChecked) {
          dismiss();
        }
      }
    };
    window.addEventListener('wotr-voice-confirm', onConfirm);
    return () => window.removeEventListener('wotr-voice-confirm', onConfirm);
  }, [pending, allChecked, fresh, maxSeq, onSeen]);

  if (!pending) return null;

  return (
    <div style={backdrop} onClick={allChecked ? dismiss : undefined}>
      <div style={card} onClick={(e) => e.stopPropagation()}>
        <div style={{ fontSize: 16, color: '#e6b85a', fontVariant: 'small-caps', letterSpacing: 1.5, marginBottom: 12, fontWeight: 700 }}>
          ⚑ {heading.toUpperCase()}
        </div>
        <ul style={{ listStyle: 'none', margin: 0, padding: 0, textAlign: 'left' }}>
          {fresh.map((n) => {
            const isChecked = checked.has(n.seq);
            return (
              <li
                key={n.seq}
                onClick={() => toggleCheck(n.seq)}
                style={{
                  fontSize: 15,
                  padding: '8px 12px',
                  lineHeight: 1.45,
                  display: 'flex',
                  gap: 12,
                  alignItems: 'center',
                  cursor: 'pointer',
                  background: isChecked ? 'rgba(90, 74, 42, 0.25)' : 'transparent',
                  borderRadius: 6,
                  margin: '4px 0',
                  userSelect: 'none',
                }}
              >
                <input
                  type="checkbox"
                  checked={isChecked}
                  onChange={() => toggleCheck(n.seq)}
                  onClick={(ev) => ev.stopPropagation()}
                  style={{ width: 18, height: 18, cursor: 'pointer', accentColor: '#d49b4c', flexShrink: 0 }}
                />
                <span style={{ flex: 1, color: isChecked ? '#bbb' : '#f0e9d8', textDecoration: isChecked ? 'line-through' : 'none' }}>
                  <NoticeText msg={n.msg} />
                </span>
              </li>
            );
          })}
        </ul>
        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 16 }}>
          {canMarkAll && (
            <button
              style={{
                ...btn,
                marginTop: 0,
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
  );
}

/** A card's dice roll ("Rolled [1 1 4 2 1], hitting on 5+: …" — The Spirit of Mordor,
 *  Athelas, Candles of Corpses, the Eagles) drawn as dice, a success in gold, the way
 *  the battle popup shows them (player report 2k3d2m0s0a5j330q). Anything else is text. */
export function NoticeText({ msg }: { msg: string }) {
  // One roll per region — Return to Valinor's "Hitting on 6 — Grey Havens: rolled
  // [5 1], no hits; Lórien: …" — gets the dice too, a row per region (player report
  // 4o3u0x0g4g4l5o2d).
  const multi = /^Hitting on ([2-6]) — (.*)\.$/s.exec(msg);
  if (multi) {
    const target = Number(multi[1]);
    const rows = multi[2]!.split('; ').map((part) => /^(.+): rolled \[([1-6](?: [1-6])*)\], (.+)$/s.exec(part));
    if (rows.every(Boolean)) {
      return (
        <>
          {`Hitting on ${target}+`}
          {rows.map((r, i) => (
            <span key={i} style={{ display: 'block', margin: '4px 0' }}>
              <b>{r![1]}</b>{' '}{r![2]!.split(' ').map((d, j) => <CDie key={j} n={Number(d)} target={target} />)}{' '}{r![3]}
            </span>
          ))}
        </>
      );
    }
  }
  const m = /^Rolled \[([1-6](?: [1-6])*)\], (\w+) on ([2-6])\+(.*)$/s.exec(msg);
  if (!m) return <>{msg}</>;
  const dice = m[1]!.split(' ').map(Number), target = Number(m[3]);
  return (
    <>
      <span style={{ display: 'block', margin: '2px 0 4px' }}>{dice.map((d, i) => <CDie key={i} n={d} target={target} />)}</span>
      {`${m[2]![0]!.toUpperCase()}${m[2]!.slice(1)} on ${target}+${m[4]}`}
    </>
  );
}

const backdrop: React.CSSProperties = { position: 'fixed', inset: 0, background: 'rgba(8,6,3,0.6)', display: 'grid', placeItems: 'center', zIndex: 55 };
const card: React.CSSProperties = { background: '#1c1710', color: '#eee', fontFamily: 'system-ui', padding: '22px 26px', borderRadius: 14, border: '2px solid #90753c', minWidth: 400, maxWidth: 640, width: '92%', boxShadow: '0 16px 48px #000c', textAlign: 'center' };
const btn: React.CSSProperties = { padding: '9px 20px', background: '#3a3326', color: '#f0e9d8', border: '1px solid #6a5', borderRadius: 6, cursor: 'pointer', fontSize: 14 };

import { useState } from 'react';
import { Modal, Field } from '../ui';
import { useModalAction } from '../useModalAction';
import { fmt, getBucketBalance, getBucketMode, roundMoney } from '../../utils';

const OUTSIDE = 'outside';

// ── Move money ───────────────────────────────────────────────────────────────
// Money moves between buckets (or in from / out to the world outside them).
// A move is permanent: it changes what the bucket is holding, and the bucket's
// own mode then decides whether that survives the next period.
export function MoveMoneyModal({ buckets, defaultBucketId, onMove, onClose }) {
  const modalAction = useModalAction(onClose, 'Could not move that money. Please try again.');

  const firstId = buckets[0]?.id != null ? String(buckets[0].id) : '';
  const initialTo = defaultBucketId != null ? String(defaultBucketId) : firstId;
  const richest = buckets
    .filter(b => String(b.id) !== initialTo && getBucketBalance(b) > 0)
    .sort((a, b) => getBucketBalance(b) - getBucketBalance(a))[0];

  const [to, setTo] = useState(initialTo);
  const [from, setFrom] = useState(richest ? String(richest.id) : OUTSIDE);
  const [amount, setAmount] = useState(() => {
    const dest = buckets.find(b => String(b.id) === initialTo);
    const debt = dest ? Math.max(0, -getBucketBalance(dest)) : 0;
    return debt > 0 ? String(roundMoney(debt)) : '';
  });

  const find = (id) => buckets.find(b => String(b.id) === id) || null;
  const source = from === OUTSIDE ? null : find(from);
  const dest = to === OUTSIDE ? null : find(to);
  const parsed = parseFloat(amount) || 0;
  const available = source ? Math.max(0, getBucketBalance(source)) : Infinity;
  const exceeds = parsed > available + 0.0001;
  const sameEnds = from === to;
  const canSubmit = parsed > 0 && !exceeds && !sameEnds;

  const optionLabel = (b) => `${b.name} · ${fmt(getBucketBalance(b))}`;

  const submit = () => {
    if (!canSubmit) return;
    return modalAction.run(() => onMove(
      from === OUTSIDE ? null : Number(from),
      to === OUTSIDE ? null : Number(to),
      parsed,
    ));
  };

  const preview = (b, delta) => {
    if (!b) return null;
    const now = getBucketBalance(b);
    return { name: b.name, now, next: roundMoney(now + delta), mode: getBucketMode(b) };
  };
  const previews = parsed > 0 && !sameEnds && !exceeds
    ? [preview(source, -parsed), preview(dest, parsed)].filter(Boolean)
    : [];

  return (
    <Modal
      title="Move money"
      size="sm"
      onClose={modalAction.dismiss}
      footer={() => (
        <>
          <span className="spacer" />
          <button className="btn-secondary" type="button" onClick={modalAction.dismiss} disabled={modalAction.isSubmitting}>Cancel</button>
          <button className="btn-primary" type="button" onClick={submit} disabled={!canSubmit || modalAction.isSubmitting}>
            {modalAction.isSubmitting ? 'Moving…' : parsed > 0 ? `Move ${fmt(parsed)}` : 'Move'}
          </button>
        </>
      )}
    >
      <div className="stack">
        <p className="muted">
          Moves are permanent. What a bucket holds stays in it until you move it again —
          unless the bucket is set to empty each period.
        </p>

        <Field label="From">
          {id => (
            <select id={id} className="input" value={from} onChange={e => setFrom(e.target.value)}>
              <option value={OUTSIDE}>Outside the buckets (new money)</option>
              {buckets.map(b => (
                <option key={b.id} value={b.id} disabled={getBucketBalance(b) <= 0}>{optionLabel(b)}</option>
              ))}
            </select>
          )}
        </Field>

        <Field label="To">
          {id => (
            <select id={id} className="input" value={to} onChange={e => setTo(e.target.value)}>
              <option value={OUTSIDE}>Outside the buckets (take out)</option>
              {buckets.map(b => <option key={b.id} value={b.id}>{optionLabel(b)}</option>)}
            </select>
          )}
        </Field>

        <Field label="Amount">
          {id => (
            <input id={id} className="input" type="number" min="0" step="0.01" inputMode="decimal"
              placeholder="0.00" value={amount} onChange={e => setAmount(e.target.value)} autoFocus />
          )}
        </Field>

        {sameEnds && <div className="field-error" role="alert">Pick two different places.</div>}
        {exceeds && !sameEnds && (
          <div className="field-error" role="alert">
            {source.name} only holds {fmt(available)} — a move never creates debt.
          </div>
        )}

        {previews.length > 0 && (
          <div className="list">
            {previews.map(p => (
              <div key={p.name} className="list-row compact">
                <span className="list-main"><span className="list-title">{p.name}</span></span>
                <span className="metric-sm">{fmt(p.now)} → {fmt(p.next)}</span>
              </div>
            ))}
          </div>
        )}

        {modalAction.error && <div className="field-error" role="alert">{modalAction.error}</div>}
      </div>
    </Modal>
  );
}

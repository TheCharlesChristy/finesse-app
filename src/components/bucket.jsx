import { ChevronRight } from 'lucide-react';
import { describeBucketRule, fmt, getBucketFigures } from '../utils';
import { Meter } from './ui';

/** One bucket as a row: name, rule, what it holds, and how much of it is used. */
export function BucketRow({ bucket, freq, onOpen, note }) {
  const f = getBucketFigures(bucket);
  const used = f.available > 0 ? f.spent : 0;
  const tone = f.debt ? 'var(--danger)' : undefined;
  const Row = onOpen ? 'button' : 'div';
  return (
    <Row
      type={onOpen ? 'button' : undefined}
      className="list-row stacked bucket-row"
      onClick={onOpen ? () => onOpen(bucket.id) : undefined}
    >
      <span className="row row-nowrap bucket-row-top">
        <span className="list-dot" style={{ background: bucket.color || 'var(--accent)' }} aria-hidden="true" />
        <span className="list-main">
          <span className="list-title">{bucket.name}</span>
          <span className="list-sub">{note || describeBucketRule(bucket, freq)}</span>
        </span>
        <span className="bucket-balance">
          <span className="metric-sm" style={tone ? { color: tone } : undefined}>{fmt(f.balance)}</span>
          <span className="list-sub">{f.debt ? 'behind' : 'left'}</span>
        </span>
        {onOpen && <ChevronRight size={16} aria-hidden="true" className="muted" />}
      </span>
      <Meter
        thin
        value={used}
        max={f.available}
        over={f.debt || f.spent > f.available}
        label={`${bucket.name}: ${fmt(f.spent)} used of ${fmt(f.available)}`}
      />
    </Row>
  );
}

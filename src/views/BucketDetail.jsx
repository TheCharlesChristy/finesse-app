import { useMemo } from 'react';
import { format } from 'date-fns';
import { ArrowLeft, ArrowRightLeft, CreditCard, Pencil, Trash2 } from 'lucide-react';

import {
  describeBucketOutlook,
  describeBucketRule,
  getBucketFigures,
  getBucketModeLabel,
  describeBucketOutlookText,
  describeHistoryEntry,
  fmt,
  getAverageSpendPerPeriod,
  getBucketMode,
  getCategoryCycle,
  getCumulativeOverspend,
  getMerchantBreakdown,
  getPacedPeriodStatus,
  getPeriodNoun,
  getSignedAmount,
  getSurplusTarget,
  getUpcomingSubscriptionCost,
  isRefund,
  roundMoney,
  BUCKET_EMPTY,
} from '../utils';
import { Banner, IconButton, Meter } from '../components/ui';

/**
 * One bucket, all of it: what it holds, what it will do, where its money has
 * come from and gone to, and what was spent.
 */
export default function BucketDetail({
  category: bucket,
  categories = [],
  transactions = [],
  subscriptions = [],
  incomes = [],
  settings,
  onBack,
  onEdit,
  onAdjust,
  onEditTransaction,
  onDeleteTransaction,
  onClearRollover,
  onResetOverspend,
}) {
  const cycle = useMemo(
    () => (bucket ? getCategoryCycle(bucket, incomes, settings) : null),
    [bucket, incomes, settings],
  );

  const bucketTransactions = useMemo(() => (
    transactions
      .filter(tx => Number(tx.categoryId) === Number(bucket?.id))
      .sort((a, b) => new Date(b.date) - new Date(a.date))
  ), [transactions, bucket]);

  const thisPeriod = useMemo(() => (
    cycle
      ? bucketTransactions.filter(tx => {
          const date = new Date(tx.date);
          return !Number.isNaN(date.getTime()) && date >= cycle.start && date < cycle.end;
        })
      : []
  ), [bucketTransactions, cycle]);

  const merchants = useMemo(
    () => getMerchantBreakdown(bucketTransactions, { since: cycle?.start, limit: 6 }),
    [bucketTransactions, cycle],
  );
  const subs = useMemo(
    () => subscriptions.filter(sub => Number(sub.categoryId) === Number(bucket?.id)),
    [subscriptions, bucket],
  );

  if (!bucket) {
    return (
      <div className="fade-in">
        <div className="empty-state center">
          <strong>That bucket no longer exists.</strong>
          <button className="btn-primary" onClick={onBack}>Back to buckets</button>
        </div>
      </div>
    );
  }

  const f = getBucketFigures(bucket);
  const mode = getBucketMode(bucket);
  const noun = getPeriodNoun(cycle?.freq);
  const nameOf = (id) => categories.find(c => Number(c.id) === Number(id))?.name || null;
  const surplusName = nameOf(getSurplusTarget(bucket, categories));
  const average = getAverageSpendPerPeriod(bucket.id, transactions, cycle?.days || 30);
  const outlook = describeBucketOutlook(bucket, average);
  const subsDue = getUpcomingSubscriptionCost(subscriptions, bucket.id, settings, undefined, cycle?.end);
  const perDay = cycle && cycle.remaining > 0 ? roundMoney(Math.max(0, f.balance - subsDue) / cycle.remaining) : 0;
  const cumulative = getCumulativeOverspend(bucket.id, bucket.allowance, transactions, {
    freq: cycle?.freq,
    payDayOfMonth: settings?.payDayOfMonth,
    anchor: cycle?.start,
    resetAt: bucket.overspendResetAt,
  });
  const pacedPeriod = mode === BUCKET_EMPTY ? getPacedPeriodStatus(bucket, transactions, cycle) : null;
  const carried = roundMoney(bucket.rolloverBalance || 0);
  const history = Array.isArray(bucket.history) ? [...bucket.history].reverse() : [];

  return (
    <div className="fade-in stack-lg">
      <div className="section-head">
        <div className="row row-nowrap">
          <IconButton onClick={onBack} label="Back to buckets"><ArrowLeft size={16} /></IconButton>
          <span className="list-dot" style={{ background: bucket.color || 'var(--accent)' }} aria-hidden="true" />
          <div className="list-main">
            <span className="list-title">{getBucketModeLabel(bucket)}</span>
            <span className="list-sub">{describeBucketRule(bucket, cycle?.freq)}</span>
          </div>
        </div>
        <div className="row">
          <button className="btn-secondary btn-sm" onClick={() => onAdjust(bucket.id)}>
            <ArrowRightLeft size={14} aria-hidden="true" /> Move money
          </button>
          <button className="btn-secondary btn-sm" onClick={() => onEdit(bucket)}>
            <Pencil size={14} aria-hidden="true" /> Edit
          </button>
        </div>
      </div>

      <section className="hero-block" aria-label="Balance">
        <span className="hero-sub">{f.debt ? 'Behind by' : 'In this bucket'}</span>
        <span className={`hero-num ${f.debt ? 'bad' : ''}`}>{fmt(Math.abs(f.balance))}</span>
        <Meter value={f.spent} max={f.available} over={f.debt || f.spent > f.available}
          label={`${fmt(f.spent)} used of ${fmt(f.available)}`} />
        <span className="hero-sub">
          {fmt(f.spent)} used of {fmt(f.available)}
          {cycle && <> · {format(cycle.start, 'd MMM')} – {format(cycle.end, 'd MMM')} · {cycle.remaining} day{cycle.remaining === 1 ? '' : 's'} left</>}
        </span>
      </section>

      <Banner tone={f.debt ? 'warn' : 'info'} compact>
        {describeBucketOutlookText(outlook, noun)}
        {' '}
        {mode === BUCKET_EMPTY
          ? (surplusName ? `Spare money goes to ${surplusName}.` : 'Spare money is released.')
          : (f.cap && surplusName ? `Anything above the cap goes to ${surplusName}.` : '')}
      </Banner>

      <div className="facts">
        <div className="fact"><span className="fact-label">Fills</span><span className="fact-value">{fmt(bucket.allowance || 0)} / {noun}</span></div>
        {carried !== 0 && (
          <div className="fact">
            <span className="fact-label">Carried in</span>
            <span className={`fact-value ${carried < 0 ? 'bad' : ''}`}>{carried < 0 ? '−' : '+'}{fmt(Math.abs(carried))}</span>
          </div>
        )}
        {f.cap && <div className="fact"><span className="fact-label">Cap</span><span className="fact-value">{fmt(f.cap)}</span></div>}
        <div className="fact"><span className="fact-label">Safe per day</span><span className="fact-value">{fmt(perDay)}</span></div>
        {pacedPeriod && (
          <div className="fact">
            <span className="fact-label">Left {pacedPeriod.scopeLabel}</span>
            <span className={`fact-value ${pacedPeriod.left < 0 ? 'bad' : ''}`}>{fmt(pacedPeriod.left)}</span>
          </div>
        )}
        {subsDue > 0 && <div className="fact"><span className="fact-label">Subscriptions due</span><span className="fact-value">{fmt(subsDue)}</span></div>}
        {cumulative !== 0 && (
          <div className="fact">
            <span className="fact-label">{cumulative > 0 ? 'Over, all time' : 'Under, all time'}</span>
            <span className={`fact-value ${cumulative > 0 ? 'bad' : ''}`}>{fmt(Math.abs(cumulative))}</span>
          </div>
        )}
      </div>

      {(carried !== 0 && onClearRollover) || (cumulative !== 0 && onResetOverspend) ? (
        <div className="row">
          {carried !== 0 && onClearRollover && (
            <button className="btn-quiet btn-sm" onClick={() => onClearRollover(bucket.id)}>Clear the carried balance</button>
          )}
          {cumulative !== 0 && onResetOverspend && (
            <button className="btn-quiet btn-sm" onClick={() => onResetOverspend(bucket.id)}>Reset the all-time total</button>
          )}
        </div>
      ) : null}

      {history.length > 0 && (
        <section className="stack" aria-label="History">
          <div className="section-head"><h2>History</h2><span className="muted">Latest {Math.min(history.length, 12)}</span></div>
          <div className="list">
            {history.slice(0, 12).map((entry, index) => {
              const line = describeHistoryEntry(entry, nameOf);
              return (
                <div key={`${entry.at}-${index}`} className="list-row compact">
                  <span className="list-main">
                    <span className="list-title">{line.label}</span>
                    <span className="list-sub">{line.detail ? `${line.detail} · ` : ''}{format(new Date(entry.at), 'd MMM yyyy')}</span>
                  </span>
                  {line.sign !== 0 && (
                    <span className={`ledger-amount ${line.sign > 0 ? 'in' : 'out'}`}>{line.sign > 0 ? '+' : '−'}{fmt(line.amount)}</span>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {merchants.length > 0 && (
        <section className="stack" aria-label="Where it went">
          <div className="section-head"><h2>Where it went</h2><span className="muted">This period</span></div>
          <div className="list">
            {merchants.map(entry => (
              <div key={entry.label} className="list-row stacked compact">
                <span className="row row-nowrap">
                  <span className="list-main"><span className="list-title">{entry.label}</span></span>
                  <span className="ledger-amount out">{fmt(entry.total)}</span>
                </span>
                <Meter thin value={entry.total} max={merchants[0].total} tone={bucket.color || undefined} label={`${entry.label} ${fmt(entry.total)}`} />
              </div>
            ))}
          </div>
        </section>
      )}

      {subs.length > 0 && (
        <section className="stack" aria-label="Subscriptions">
          <div className="section-head"><h2>Subscriptions</h2></div>
          <div className="list">
            {subs.map(sub => (
              <div key={sub.id} className="list-row compact">
                <CreditCard size={16} className="muted" aria-hidden="true" />
                <span className="list-main">
                  <span className="list-title">{sub.name}</span>
                  <span className="list-sub">{sub.active === false ? 'Paused' : sub.nextDueAt ? `Next ${format(new Date(sub.nextDueAt), 'd MMM')}` : ''}</span>
                </span>
                <span className="ledger-amount out">−{fmt(sub.amount || 0)}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="stack" aria-label="Transactions">
        <div className="section-head">
          <h2>Spending</h2>
          {bucketTransactions.length > 0 && (
            <span className="muted">
              This period {fmt(thisPeriod.reduce((sum, tx) => sum + getSignedAmount(tx), 0))}
            </span>
          )}
        </div>
        {bucketTransactions.length === 0 ? (
          <div className="empty-state"><strong>Nothing spent from this bucket yet</strong></div>
        ) : (
          <div className="list scroll-region">
            {bucketTransactions.slice(0, 60).map(tx => {
              const refund = isRefund(tx);
              const inPeriod = cycle && new Date(tx.date) >= cycle.start && new Date(tx.date) < cycle.end;
              return (
                <div key={tx.id} className="list-row compact" style={inPeriod ? undefined : { opacity: 0.65 }}>
                  <span className="list-main">
                    <span className="list-title">{tx.note || bucket.name}</span>
                    <span className="list-sub">
                      {format(new Date(tx.date), 'd MMM yyyy')}
                      {tx.subscriptionId ? ' · subscription' : ''}{tx.splitGroupId ? ' · split' : ''}
                    </span>
                  </span>
                  <span className={`ledger-amount ${refund ? 'in' : 'out'}`}>{refund ? '+' : '−'}{fmt(tx.amount)}</span>
                  <IconButton onClick={() => onEditTransaction(tx)} label={`Edit ${tx.note || bucket.name}`} className="btn-icon btn-icon-quiet"><Pencil size={14} /></IconButton>
                  <IconButton onClick={() => onDeleteTransaction(tx)} label={`Delete ${tx.note || bucket.name}`} className="btn-icon btn-icon-quiet"><Trash2 size={14} /></IconButton>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

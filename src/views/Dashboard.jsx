import { useMemo, useState } from 'react';
import { format } from 'date-fns';
import { AlertCircle, ArrowRightLeft, ChevronRight, Plus, Sparkles } from 'lucide-react';
import {
  fmt,
  getAllocationPercentTotal,
  getBucketBalance,
  getCategoryCycle,
  getCycleComparison,
  getIncomeAllocationUsage,
  getSafeToSpend,
  isRefund,
  normalizeIncomeAllocations,
  roundMoney,
} from '../utils';
import { Banner, EmptyState } from '../components/ui';
import { BucketRow } from '../components/bucket';
import Wizard from '../components/Wizard';

const HOME_BUCKETS = 6;
const HOME_ACTIVITY = 6;

/**
 * Home: one number, then what needs you, then the buckets and the latest spend.
 *
 * Everything else that used to live here — the income sources, the per-bucket
 * pacing chips, the cycle comparison — moved to where it is acted on (Buckets,
 * Income, a bucket's own page). This page only answers "can I spend today?".
 */
export default function Dashboard({
  categories, settings, transactions, incomes = [], subscriptions = [], goalCommitment = 0,
  onAddTx, onAddCategory, onAddIncome,
  onEditTransaction, onOpenCategory, onOpenBuckets, onOpenActivity, onRunWizard,
  onAdjust,
}) {
  const [wizardDismissed, setWizardDismissed] = useState(false);

  const balances = useMemo(() => categories.map(c => ({ bucket: c, balance: getBucketBalance(c) })), [categories]);
  const held = roundMoney(balances.reduce((sum, row) => sum + Math.max(0, row.balance), 0));
  const debt = roundMoney(balances.reduce((sum, row) => sum + Math.max(0, -row.balance), 0));
  const spent = roundMoney(categories.reduce((sum, c) => sum + (c.spent || 0), 0));
  const behind = balances.filter(row => row.balance < 0);

  const safeToSpend = useMemo(
    () => getSafeToSpend({ categories, incomes, subscriptions, settings, goalCommitment }),
    [categories, incomes, subscriptions, settings, goalCommitment],
  );
  const comparison = useMemo(
    () => getCycleComparison(transactions, categories, incomes, settings),
    [transactions, categories, incomes, settings],
  );

  const incomeUsage = useMemo(() => getIncomeAllocationUsage(incomes, categories), [incomes, categories]);
  const incomeIds = useMemo(() => new Set(incomes.map(income => Number(income.id))), [incomes]);
  const unfunded = categories.filter(cat => {
    if (incomes.length === 0) return false;
    const allocations = normalizeIncomeAllocations(cat.incomeAllocations);
    return Math.abs(getAllocationPercentTotal(allocations) - 100) > 0.01
      || allocations.some(a => !incomeIds.has(a.incomeId));
  });
  const overFilled = incomes.filter(income => (incomeUsage[String(income.id)] || 0) > (income.amount || 0) + 0.005);

  // Those that need you first — then the rest in the order the user keeps them.
  const shown = useMemo(() => {
    const rows = categories.map(bucket => ({
      bucket,
      freq: getCategoryCycle(bucket, incomes, settings).freq,
      debt: getBucketBalance(bucket) < 0,
    }));
    return [...rows.filter(r => r.debt), ...rows.filter(r => !r.debt)].slice(0, HOME_BUCKETS);
  }, [categories, incomes, settings]);

  const catMap = useMemo(() => Object.fromEntries(categories.map(c => [c.id, c])), [categories]);
  const recent = transactions.slice(0, HOME_ACTIVITY);
  const isNewUser = incomes.length === 0 && categories.length === 0 && transactions.length === 0;

  if (isNewUser && onRunWizard && !wizardDismissed) {
    return <div className="fade-in"><Wizard onComplete={onRunWizard} onSkip={() => setWizardDismissed(true)} /></div>;
  }

  if (isNewUser) {
    return (
      <div className="fade-in">
        <EmptyState
          icon={Sparkles}
          title="Welcome to Finesse"
          center
          action={<button className="btn-primary" onClick={onAddIncome}>Add your income</button>}
        >
          Start with what you earn. Then split it into buckets that fill every pay day.
        </EmptyState>
      </div>
    );
  }

  const safe = safeToSpend.today;

  return (
    <div className="fade-in stack-lg">
      {categories.length > 0 && (
        <section className="hero-block" aria-label="Safe to spend today">
          <span className="hero-sub">Safe to spend today</span>
          <span className={`hero-num ${safe > 0 ? 'good' : 'bad'}`}>{fmt(safe)}</span>
          <span className="hero-sub">
            {fmt(safeToSpend.week)} this week · {fmt(safeToSpend.toReset)} until the next fill
            {safeToSpend.daysToReset != null && <> · {safeToSpend.daysToReset} day{safeToSpend.daysToReset === 1 ? '' : 's'}</>}
          </span>
          <div className="facts">
            <div className="fact"><span className="fact-label">In buckets</span><span className="fact-value">{fmt(held)}</span></div>
            <div className="fact"><span className="fact-label">Spent this period</span><span className="fact-value">{fmt(spent)}</span></div>
            {debt > 0 && <div className="fact"><span className="fact-label">Behind</span><span className="fact-value bad">{fmt(debt)}</span></div>}
            {safeToSpend.committedSubscriptions > 0 && (
              <div className="fact"><span className="fact-label">Subscriptions due</span><span className="fact-value">{fmt(safeToSpend.committedSubscriptions)}</span></div>
            )}
            {safeToSpend.committedGoals > 0 && (
              <div className="fact"><span className="fact-label">Savings due</span><span className="fact-value">{fmt(safeToSpend.committedGoals)}</span></div>
            )}
          </div>
        </section>
      )}

      {behind.length > 0 && (
        <Banner
          tone="warn"
          icon={AlertCircle}
          title={behind.length === 1 ? `${behind[0].bucket.name} is ${fmt(-behind[0].balance)} behind` : `${behind.length} buckets are behind`}
          actions={onAdjust && (
            <button className="btn-secondary btn-sm" onClick={() => onAdjust(behind[0].bucket.id)}>
              <ArrowRightLeft size={14} aria-hidden="true" /> Cover it
            </button>
          )}
        >
          {behind.length === 1
            ? 'Debt always carries into the next period, whatever the bucket is set to do with spare money.'
            : behind.map(row => `${row.bucket.name} ${fmt(-row.balance)}`).join(' · ')}
        </Banner>
      )}

      {(unfunded.length > 0 || overFilled.length > 0) && (
        <Banner tone="info" icon={AlertCircle} title="Funding check">
          {[...unfunded.map(c => `${c.name} isn't fully funded`), ...overFilled.map(i => `${i.name} is filling more than it pays`)].join(' · ')}
        </Banner>
      )}

      <section className="stack" aria-label="Buckets">
        <div className="section-head">
          <h2>Buckets</h2>
          <div className="row">
            {onOpenBuckets && categories.length > HOME_BUCKETS && (
              <button className="btn-quiet btn-sm" onClick={onOpenBuckets}>See all {categories.length} <ChevronRight size={14} aria-hidden="true" /></button>
            )}
            <button className="btn-secondary btn-sm" onClick={onAddCategory} disabled={incomes.length === 0}
              title={incomes.length === 0 ? 'Add an income first' : undefined}>
              <Plus size={14} aria-hidden="true" /> Bucket
            </button>
          </div>
        </div>
        {categories.length === 0 ? (
          <EmptyState
            title={incomes.length === 0 ? 'Add an income first' : 'No buckets yet'}
            action={incomes.length === 0
              ? <button className="btn-primary" onClick={onAddIncome}>Add income</button>
              : <button className="btn-primary" onClick={onAddCategory}>Create a bucket</button>}
          >
            {incomes.length === 0
              ? 'A bucket is filled from your pay, so Finesse needs to know what you earn.'
              : 'A bucket is a pot you fill each period. Keep what is left, or empty it and start fresh.'}
          </EmptyState>
        ) : (
          <div className="list">
            {shown.map(row => (
              <BucketRow key={row.bucket.id} bucket={row.bucket} freq={row.freq} onOpen={onOpenCategory} />
            ))}
          </div>
        )}
      </section>

      <section className="stack" aria-label="Recent spending">
        <div className="section-head">
          <h2>Recent</h2>
          <div className="row">
            {onOpenActivity && transactions.length > HOME_ACTIVITY && (
              <button className="btn-quiet btn-sm" onClick={onOpenActivity}>All activity <ChevronRight size={14} aria-hidden="true" /></button>
            )}
            <button className="btn-primary btn-sm" onClick={onAddTx} disabled={categories.length === 0}>
              <Plus size={14} aria-hidden="true" /> Expense
            </button>
          </div>
        </div>
        {recent.length === 0 ? (
          <EmptyState title="Nothing logged yet">Log what you spend and each bucket updates straight away.</EmptyState>
        ) : (
          <div className="list">
            {recent.map(tx => {
              const refund = isRefund(tx);
              const bucket = catMap[tx.categoryId];
              return (
                <button key={tx.id} type="button" className="list-row" onClick={() => onEditTransaction?.(tx)}>
                  <span className="list-dot" style={{ background: bucket?.color || 'var(--accent)' }} aria-hidden="true" />
                  <span className="list-main">
                    <span className="list-title">{tx.note || bucket?.name || 'Expense'}</span>
                    <span className="list-sub">{bucket?.name} · {format(new Date(tx.date), 'd MMM')}</span>
                  </span>
                  <span className={`ledger-amount ${refund ? 'in' : 'out'}`}>{refund ? '+' : '−'}{fmt(tx.amount)}</span>
                </button>
              );
            })}
          </div>
        )}
        {comparison.previousTotal > 0 && (
          <p className="muted">
            {comparison.change === 0
              ? 'Spending matches the same point last period.'
              : `Spending is ${fmt(Math.abs(comparison.change))} ${comparison.change > 0 ? 'more' : 'less'} than at this point last period.`}
          </p>
        )}
      </section>
    </div>
  );
}

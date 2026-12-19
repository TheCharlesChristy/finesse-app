import { useMemo } from 'react';
import { format } from 'date-fns';
import { ArrowRightLeft, Gift, Pencil, Plus, Trash2, Wallet, Zap, Clock } from 'lucide-react';
import {
  BUCKET_EMPTY,
  calcNextReset,
  fmt,
  getBucketBalance,
  getBucketMode,
  getCategoryCycle,
  getIncomeAllocationUsage,
  getNormalisedAllowanceTotal,
  getNormalisedIncomeTotal,
  hasMixedIncomeFrequencies,
  roundMoney,
} from '../utils';
import { EmptyState, Meter, OverflowMenu, Tabs } from '../components/ui';
import { BucketRow } from '../components/bucket';

const TABS = [
  { id: 'buckets', label: 'Buckets' },
  { id: 'income', label: 'Income' },
];

const FREQ_LABEL = {
  weekly: 'Weekly',
  fortnightly: 'Fortnightly',
  '4weekly': 'Every 4 weeks',
  monthly: 'Monthly',
};

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return s[(v - 20) % 10] || s[v] || s[0];
}

/**
 * Where the money is kept, and where it comes from.
 *
 * A bucket is filled from income every period. Some keep what is left and keep
 * filling for ever; some are emptied and start fresh. Either way a bucket that
 * has gone below zero carries that debt forward.
 */
export default function Buckets({
  tab = 'buckets',
  onTabChange,
  categories = [],
  incomes = [],
  settings,
  onAddCategory, onAddIncome, onAddOneOffIncome,
  onOpenCategory, onAdjust,
  onIncomeHoldToggle, onIncomeFastForward, onEditIncome, onDeleteIncome,
}) {
  return (
    <div className="fade-in stack-lg">
      <Tabs label="Buckets sections" tabs={TABS} value={tab} onChange={onTabChange} />
      {tab === 'buckets' && (
        <BucketsPanel
          categories={categories} incomes={incomes} settings={settings}
          onAddCategory={onAddCategory} onAddIncome={onAddIncome}
          onOpenCategory={onOpenCategory} onAdjust={onAdjust}
        />
      )}
      {tab === 'income' && (
        <IncomePanel
          incomes={incomes} categories={categories}
          onAddIncome={onAddIncome} onAddOneOffIncome={onAddOneOffIncome}
          onIncomeHoldToggle={onIncomeHoldToggle} onIncomeFastForward={onIncomeFastForward}
          onEditIncome={onEditIncome} onDeleteIncome={onDeleteIncome}
        />
      )}
    </div>
  );
}

function BucketsPanel({ categories, incomes, settings, onAddCategory, onAddIncome, onOpenCategory, onAdjust }) {
  const rows = useMemo(() => categories.map(bucket => ({
    bucket,
    freq: getCategoryCycle(bucket, incomes, settings).freq,
    mode: getBucketMode(bucket),
    balance: getBucketBalance(bucket),
  })), [categories, incomes, settings]);

  const keeping = rows.filter(r => r.mode !== BUCKET_EMPTY);
  const emptying = rows.filter(r => r.mode === BUCKET_EMPTY);
  const held = roundMoney(rows.reduce((sum, r) => sum + Math.max(0, r.balance), 0));
  const debt = roundMoney(rows.reduce((sum, r) => sum + Math.max(0, -r.balance), 0));
  const monthlyIncome = incomes.length > 0 ? getNormalisedIncomeTotal(incomes, 'month') : 0;
  const monthlyFill = incomes.length > 0 ? getNormalisedAllowanceTotal(categories, incomes, 'month') : 0;
  const unallocated = roundMoney(monthlyIncome - monthlyFill);

  if (categories.length === 0) {
    return (
      <EmptyState
        icon={Wallet}
        center
        title={incomes.length === 0 ? 'Add an income first' : 'Create your first bucket'}
        action={incomes.length === 0
          ? <button className="btn-primary" onClick={onAddIncome}>Add income</button>
          : <button className="btn-primary" onClick={onAddCategory}>Create a bucket</button>}
      >
        Buckets are filled from your pay each period. Some keep what is left and keep filling for ever; others are emptied and start fresh. A bucket that goes below zero always carries that debt forward.
      </EmptyState>
    );
  }

  const group = (title, hint, list) => list.length > 0 && (
    <section className="stack" aria-label={title}>
      <div className="section-head"><h2>{title}</h2><span className="muted">{hint}</span></div>
      <div className="list">
        {list.map(r => <BucketRow key={r.bucket.id} bucket={r.bucket} freq={r.freq} onOpen={onOpenCategory} />)}
      </div>
    </section>
  );

  return (
    <>
      <div className="section-head">
        <div className="facts">
          <div className="fact"><span className="fact-label">In buckets</span><span className="fact-value">{fmt(held)}</span></div>
          <div className="fact"><span className="fact-label">Filling per month</span><span className="fact-value">{fmt(monthlyFill)}</span></div>
          {incomes.length > 0 && (
            <div className="fact">
              <span className="fact-label">{unallocated < 0 ? 'Over-filled' : 'Not in a bucket'}</span>
              <span className={`fact-value ${unallocated < 0 ? 'bad' : ''}`}>{fmt(Math.abs(unallocated))}</span>
            </div>
          )}
          {debt > 0 && <div className="fact"><span className="fact-label">Behind</span><span className="fact-value bad">{fmt(debt)}</span></div>}
        </div>
        <div className="row">
          <button className="btn-secondary btn-sm" onClick={() => onAdjust(null)}>
            <ArrowRightLeft size={14} aria-hidden="true" /> Move money
          </button>
          <button className="btn-primary btn-sm" onClick={onAddCategory}>
            <Plus size={14} aria-hidden="true" /> Bucket
          </button>
        </div>
      </div>

      {group('Keeps filling', 'Leftover stays and builds up', keeping)}
      {group('Empties each period', 'Leftover is passed on or released', emptying)}
    </>
  );
}

function IncomePanel({
  incomes, categories, onAddIncome, onAddOneOffIncome,
  onIncomeHoldToggle, onIncomeFastForward, onEditIncome, onDeleteIncome,
}) {
  const usage = useMemo(() => getIncomeAllocationUsage(incomes, categories), [incomes, categories]);
  const mixed = hasMixedIncomeFrequencies(incomes);

  return (
    <>
      <div className="section-head">
        <h2>Income</h2>
        <div className="row">
          <button className="btn-secondary btn-sm" onClick={onAddOneOffIncome} disabled={categories.length === 0}
            title={categories.length === 0 ? 'Create a bucket first' : 'Add one-off money to a bucket'}>
            <Gift size={14} aria-hidden="true" /> One-off
          </button>
          <button className="btn-primary btn-sm" onClick={onAddIncome}>
            <Plus size={14} aria-hidden="true" /> Income
          </button>
        </div>
      </div>

      {incomes.length === 0 ? (
        <EmptyState
          icon={Wallet}
          center
          title="No income yet"
          action={<button className="btn-primary" onClick={onAddIncome}>Add your first income</button>}
        >
          Buckets fill from what you earn, so everything starts here.
        </EmptyState>
      ) : (
        <div className="list">
          {incomes.map(income => {
            const freq = income.resetFrequency || (income.payDayOfMonth ? 'monthly' : null);
            const next = freq
              ? calcNextReset(freq, income.payDayOfMonth, income.lastPaid ? new Date(income.lastPaid) : new Date())
              : null;
            const used = usage[String(income.id)] || 0;
            const free = roundMoney((income.amount || 0) - used);
            return (
              <div key={income.id} className="income-row">
                <div className="income-main">
                  <span className="row row-tight">
                    <strong>{income.name}</strong>
                    {income.holdActive && <span className="status-warn">Held</span>}
                  </span>
                  <span className="list-sub">
                    {freq ? FREQ_LABEL[freq] : 'No schedule'}
                    {freq === 'monthly' && income.payDayOfMonth ? ` · ${income.payDayOfMonth}${ordinal(income.payDayOfMonth)}` : ''}
                    {next ? ` · next ${format(next, 'd MMM yyyy')}` : ''}
                  </span>
                  <span className="list-sub" style={free < 0 ? { color: 'var(--danger)' } : undefined}>
                    {fmt(used)} filling buckets · {fmt(Math.abs(free))} {free < 0 ? 'over' : 'free'}
                  </span>
                  <Meter thin value={used} max={income.amount || 0} over={free < 0} label={`${income.name} allocated`} />
                </div>
                <div className="income-side">
                  <span className="metric-sm">{fmt(income.amount || 0)}</span>
                  <OverflowMenu
                    label={`${income.name} actions`}
                    items={[
                      { label: 'Paid early', icon: <Zap size={15} />, onSelect: () => onIncomeFastForward(income.id) },
                      { label: income.holdActive ? 'Resume' : 'Hold', icon: <Clock size={15} />, onSelect: () => onIncomeHoldToggle(income.id) },
                      { label: 'Edit', icon: <Pencil size={15} />, onSelect: () => onEditIncome(income) },
                      { label: 'Delete', icon: <Trash2 size={15} />, danger: true, onSelect: () => onDeleteIncome(income) },
                    ]}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
      {mixed && <p className="muted">Your income sources pay on different schedules, so totals are shown as a monthly rate.</p>}
    </>
  );
}

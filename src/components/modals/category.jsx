import { useState, useMemo, useEffect } from 'react';
import { Modal, Field, Segmented } from '../ui';
import { useModalAction } from '../useModalAction';
import {
  BUCKET_EMPTY,
  BUCKET_KEEP,
  evaluateFormula,
  formatPacedAllowancePeriod,
  fmt,
  getBucketMode,
  getIncomeCycleDays,
  getPacedAllowanceMonthlyTotal,
  normalizeIncomeAllocations,
  roundMoney,
} from '../../utils';
import {
  ColourPicker,
  FormulaInput,
  INCOME_CYCLE_LABELS,
  IncomeAllocationEditor,
  PALETTE,
  getActiveToken,
  getAllocationValidation,
  getLinkedCycleFreq,
  isFormulaInput,
  makeAutoIncomeAllocations,
} from './shared';

const MODE_OPTIONS = [
  { value: BUCKET_KEEP, label: 'Keep what’s left' },
  { value: BUCKET_EMPTY, label: 'Empty it' },
];

/**
 * The one bucket form, for adding and editing alike.
 *
 * A bucket is filled every period. At the end of one, `keep` leaves what is
 * left in it (it keeps filling, up to an optional cap) and `empty` clears it so
 * the next period starts fresh. Spare money that is cleared, or that spills past
 * a cap, can be passed to another bucket. Whatever the setting, a bucket that is
 * behind carries that debt forward — so there is no switch for it.
 */
function BucketModal({ existing = null, onSubmit, onClose, variables = [], categories = [], incomes = [] }) {
  const editing = Boolean(existing);
  const modalAction = useModalAction(onClose, 'Could not save the bucket. Your entries are still here; please try again.');
  const others = existing ? categories.filter(c => c.id !== existing.id) : categories;

  const [name, setName] = useState(existing?.name || '');
  const [allowanceInput, setAllowanceInput] = useState(existing ? (existing.allowanceFormula || String(existing.allowance ?? '')) : '');
  const [pacedEnabled, setPacedEnabled] = useState(Boolean(existing?.pacedAllowanceEnabled || existing?.dailyAllowanceEnabled));
  const [pacedAmount, setPacedAmount] = useState(
    existing?.pacedAllowanceAmount != null ? String(existing.pacedAllowanceAmount)
      : existing?.dailyAllowanceAmount != null ? String(existing.dailyAllowanceAmount) : '',
  );
  const [pacedInterval, setPacedInterval] = useState(String(existing?.pacedAllowanceInterval || 1));
  const [pacedUnit, setPacedUnit] = useState(existing?.pacedAllowanceUnit || 'day');
  const [color, setColor] = useState(existing?.color || PALETTE[0]);
  const [mode, setMode] = useState(existing ? getBucketMode(existing) : BUCKET_KEEP);
  const [capInput, setCapInput] = useState(existing?.bucketCap > 0 ? String(existing.bucketCap) : '');
  const [surplusTo, setSurplusTo] = useState(existing?.surplusTo != null ? String(existing.surplusTo) : '');
  const [incomeAllocations, setIncomeAllocations] = useState(() => (
    existing?.incomeAllocations?.length
      ? normalizeIncomeAllocations(existing.incomeAllocations)
      : makeAutoIncomeAllocations(existing?.allowance || 0, incomes, categories, existing?.id)
  ));
  const [allocTouched, setAllocTouched] = useState(() => Boolean(existing?.incomeAllocations?.length));

  const cycleFreq = useMemo(() => getLinkedCycleFreq(incomeAllocations, incomes), [incomeAllocations, incomes]);
  const cycleDays = cycleFreq ? getIncomeCycleDays(cycleFreq) : null;
  const cycleLabel = INCOME_CYCLE_LABELS[cycleFreq] ?? 'month';

  const isFormula = !pacedEnabled && isFormulaInput(allowanceInput);
  const pacedPerCycle = getPacedAllowanceMonthlyTotal(parseFloat(pacedAmount) || 0, pacedInterval, pacedUnit, undefined, cycleDays);
  const pacedPeriodLabel = formatPacedAllowancePeriod(pacedInterval, pacedUnit);
  const formulaResult = useMemo(
    () => (isFormula ? evaluateFormula(allowanceInput, variables, categories, incomes) : null),
    [allowanceInput, isFormula, variables, categories, incomes],
  );
  const fill = pacedEnabled ? pacedPerCycle : isFormula ? (formulaResult ?? 0) : (parseFloat(allowanceInput) || 0);
  const allocationValidation = useMemo(
    () => getAllocationValidation(fill, incomeAllocations, incomes, categories, existing?.id),
    [fill, incomeAllocations, incomes, categories, existing?.id],
  );

  useEffect(() => {
    if (allocTouched) return;
    // Deliberate: allocations are derived from the fill, but for a paced bucket
    // the fill itself depends on the cycle length of the incomes those
    // allocations point at. That circle can't be resolved during a single
    // render, so this settles it after one — which is what the rule flags.
    // Converges because it only writes while the user hasn't touched the split.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setIncomeAllocations(makeAutoIncomeAllocations(fill, incomes, categories, existing?.id));
  }, [allocTouched, fill, incomes, categories, existing?.id]);

  const handleAllocationChange = (next) => { setAllocTouched(true); setIncomeAllocations(next); };
  const handleAutoAllocate = () => { setAllocTouched(true); setIncomeAllocations(makeAutoIncomeAllocations(fill, incomes, categories, existing?.id)); };

  const cap = roundMoney(parseFloat(capInput) || 0);
  const capBelowFill = mode === BUCKET_KEEP && cap > 0 && cap < fill;
  const showSurplus = mode === BUCKET_EMPTY || cap > 0;
  const valid = Boolean(name.trim())
    && (pacedEnabled ? parseFloat(pacedAmount) > 0 : Boolean(allowanceInput))
    && !(isFormula && formulaResult === null)
    && allocationValidation.isValid;

  const submit = () => {
    if (!valid) return;
    const data = {
      name: name.trim(),
      allowance: fill,
      allowanceFormula: pacedEnabled ? null : isFormula ? allowanceInput : null,
      incomeAllocations: normalizeIncomeAllocations(incomeAllocations),
      pacedAllowanceEnabled: pacedEnabled,
      pacedAllowanceAmount: pacedEnabled ? roundMoney(pacedAmount) : null,
      pacedAllowanceInterval: pacedEnabled ? Math.max(1, parseInt(pacedInterval) || 1) : null,
      pacedAllowanceUnit: pacedEnabled ? pacedUnit : null,
      dailyAllowanceEnabled: false,
      dailyAllowanceAmount: null,
      resetFrequency: null,
      payDayOfMonth: null,
      bucketMode: mode,
      rolloverEnabled: mode === BUCKET_KEEP,
      bucketCap: mode === BUCKET_KEEP && cap > 0 ? cap : null,
      surplusTo: showSurplus && surplusTo ? Number(surplusTo) : null,
      color,
      ...(editing ? null : { lastReset: new Date().toISOString(), rolloverBalance: 0, history: [] }),
    };
    return modalAction.run(() => onSubmit(data));
  };

  return (
    <Modal
      title={editing ? 'Edit bucket' : 'New bucket'}
      onClose={modalAction.dismiss}
      footer={() => (
        <>
          <span className="spacer" />
          <button className="btn-secondary" type="button" onClick={modalAction.dismiss} disabled={modalAction.isSubmitting}>Cancel</button>
          <button className="btn-primary" type="button" onClick={submit} disabled={modalAction.isSubmitting || !valid}>
            {modalAction.isSubmitting ? 'Saving…' : editing ? 'Save' : 'Create bucket'}
          </button>
        </>
      )}
    >
      <div className="stack-lg">
        <Field label="Name">
          {id => <input id={id} className="input" placeholder="e.g. Groceries" value={name} onChange={e => setName(e.target.value)} autoFocus={!editing} />}
        </Field>

        <div className="stack">
          <Segmented
            label="Fills with"
            value={pacedEnabled ? 'repeat' : 'total'}
            onChange={(value) => setPacedEnabled(value === 'repeat')}
            options={[{ value: 'total', label: `An amount each ${cycleLabel}` }, { value: 'repeat', label: 'A repeating amount' }]}
          />
          {pacedEnabled ? (
            <>
              <div className="grid-3">
                <input className="input" aria-label="Amount" type="number" min="0" step="0.01" inputMode="decimal" placeholder="15.00" value={pacedAmount} onChange={e => setPacedAmount(e.target.value)} />
                <input className="input" aria-label="Every" type="number" min="1" step="1" value={pacedInterval} onChange={e => setPacedInterval(e.target.value)} />
                <select className="input" aria-label="Unit" value={pacedUnit} onChange={e => setPacedUnit(e.target.value)}>
                  <option value="day">Day(s)</option>
                  <option value="week">Week(s)</option>
                  <option value="month">Month(s)</option>
                </select>
              </div>
              <p className="field-hint">{fmt(parseFloat(pacedAmount) || 0)} every {pacedPeriodLabel} · {fmt(pacedPerCycle)} per {cycleLabel}</p>
            </>
          ) : (
            <>
              <FormulaInput
                value={allowanceInput}
                onChange={setAllowanceInput}
                onKeyDown={e => { if (e.key === 'Enter' && !getActiveToken(allowanceInput)) submit(); }}
                placeholder="300  or  {Salary} * 0.3  or  [Groceries] * 0.1"
                variables={variables}
                categories={categories}
                incomes={incomes}
              />
              {isFormula && allowanceInput ? (
                <p className="field-hint" style={{ color: formulaResult !== null ? 'var(--good)' : 'var(--danger)' }}>
                  {formulaResult !== null ? `= ${fmt(formulaResult)}` : 'Invalid formula'}
                </p>
              ) : (
                <p className="field-hint">A number, or a formula: $ for variables, [ for buckets, {'{'} for incomes.</p>
              )}
            </>
          )}
        </div>

        <IncomeAllocationEditor
          allowance={fill}
          allocations={incomeAllocations}
          onChange={handleAllocationChange}
          incomes={incomes}
          categories={categories}
          excludeCategoryId={existing?.id ?? null}
          onAutoAllocate={handleAutoAllocate}
        />

        <div className="stack">
          <Segmented label="At the end of each period" value={mode} onChange={setMode} options={MODE_OPTIONS} />
          <p className="field-hint">
            {mode === BUCKET_KEEP
              ? 'What you don’t spend stays in the bucket and it keeps filling — savings, a holiday, a buffer.'
              : 'Whatever is left is cleared and the next period starts fresh — groceries, fun money, anything with no carry-over.'}
            {' '}If you overspend, the debt always carries into the next period.
          </p>

          {mode === BUCKET_KEEP && (
            <Field label="Stop at (optional)" hint={capBelowFill ? 'A limit below one fill is ignored.' : 'Once it holds this much, new money spills over instead of piling up.'}>
              {id => <input id={id} className="input" type="number" min="0" step="0.01" inputMode="decimal" placeholder="No limit" value={capInput} onChange={e => setCapInput(e.target.value)} />}
            </Field>
          )}

          {showSurplus && (
            <Field label={mode === BUCKET_EMPTY ? 'Spare money goes to' : 'Anything above the limit goes to'}>
              {id => (
                <select id={id} className="input" value={surplusTo} onChange={e => setSurplusTo(e.target.value)}>
                  <option value="">Nowhere — it’s released</option>
                  {others.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              )}
            </Field>
          )}
        </div>

        <ColourPicker color={color} onChange={setColor} />
        {modalAction.error && <div className="field-error" role="alert">{modalAction.error}</div>}
      </div>
    </Modal>
  );
}

export function AddCategoryModal({ onAdd, ...rest }) {
  return <BucketModal onSubmit={onAdd} {...rest} />;
}

export function EditCategoryModal({ category, onSave, ...rest }) {
  return <BucketModal existing={category} onSubmit={(data) => onSave(category.id, data)} {...rest} />;
}

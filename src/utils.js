import { addDays, addMonths, addWeeks, addYears, getDate, getDaysInMonth, setDate, isAfter, isBefore, differenceInDays, format, startOfDay, subMonths } from 'date-fns';
import { compressToEncodedURIComponent, decompressFromEncodedURIComponent } from 'lz-string';

// ── Schedule helpers ─────────────────────────────────────────────────────────

/**
 * Given a pay day of month (e.g. 25) and today's date,
 * calculate when the next reset *should* happen per schedule.
 */
export function calcNextScheduledReset(payDayOfMonth, fromDate = new Date()) {
  const today = startOfDay(fromDate);
  let candidate = setDate(new Date(today.getFullYear(), today.getMonth(), 1), payDayOfMonth);
  // If today is on or after pay day this month, next reset is next month
  if (!isBefore(today, candidate)) {
    candidate = setDate(addMonths(candidate, 1), payDayOfMonth);
  }
  return candidate;
}

/**
 * Returns the effective next reset date, taking into account fast-forward and hold states.
 * - fastForwardDate: if set, the next reset is this date (user got paid early)
 * - holdUntilDate: if set, the reset is paused until this date
 * - Otherwise: use scheduled date
 */
export function getEffectiveNextReset(settings) {
  if (!settings) return null;
  const scheduled = calcNextScheduledReset(settings.payDayOfMonth || 25);
  if (settings.fastForwardDate) {
    const ff = new Date(settings.fastForwardDate);
    if (isAfter(ff, new Date())) return ff;
  }
  if (settings.holdActive) {
    // Hold: show scheduled date but flag it
    return { date: scheduled, held: true };
  }
  return { date: scheduled, held: false };
}

/**
 * Days until the effective next reset.
 */
export function daysUntilReset(settings) {
  const result = getEffectiveNextReset(settings);
  if (!result) return null;
  const d = result.date || result;
  return Math.max(0, differenceInDays(startOfDay(d), startOfDay(new Date())));
}

/**
 * Next reset date for a given frequency, computed from the last reset date.
 * For weekly/fortnightly/4weekly: adds the interval to fromDate.
 * For monthly: uses the next occurrence of payDayOfMonth.
 */
export function calcNextReset(resetFrequency, payDayOfMonth, fromDate = new Date()) {
  const base = startOfDay(fromDate);
  switch (resetFrequency) {
    case 'weekly':      return addWeeks(base, 1);
    case 'fortnightly': return addWeeks(base, 2);
    case '4weekly':     return addWeeks(base, 4);
    case 'monthly':
    default:            return calcNextScheduledReset(payDayOfMonth || 1, fromDate);
  }
}

export function addRecurringInterval(fromDate = new Date(), intervalUnit = 'month', interval = 1) {
  const base = startOfDay(fromDate);
  const amount = Math.max(1, Number(interval) || 1);

  switch (intervalUnit) {
    case 'day':
      return addDays(base, amount);
    case 'week':
      return addWeeks(base, amount);
    case 'year':
      return addYears(base, amount);
    case 'month':
    default:
      return addMonths(base, amount);
  }
}

export function getNextRecurringDate(fromDate = new Date(), intervalUnit = 'month', interval = 1, now = new Date()) {
  let next = addRecurringInterval(fromDate, intervalUnit, interval);
  let guard = 0;
  while (next <= now && guard < 240) {
    next = addRecurringInterval(next, intervalUnit, interval);
    guard += 1;
  }
  return next;
}

// ── Income allocation helpers ────────────────────────────────────────────────

// Mean Gregorian month length. Used for period conversion so that "monthly"
// means the same thing in February as it does in March.
export const AVERAGE_MONTH_DAYS = 365.25 / 12;

export function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function toValidDate(value) {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

// Effective allowance = base allowance
//   + any temporary top-up funded from unallocated income for this cycle
//   + anything rolled over from previous cycles.
//
// The three are kept as separate fields because they behave differently at
// reset: `temporaryBoost` is cleared, `rolloverBalance` is *created*, and
// `allowance` is untouched. None of them affect the recurring base allowance
// used for income allocation, formulas, or pacing.
export function getEffectiveAllowance(category) {
  return roundMoney(
    (Number(category?.allowance) || 0)
    + (Number(category?.temporaryBoost) || 0)
    + (Number(category?.rolloverBalance) || 0)
  );
}

// ── Buckets ──────────────────────────────────────────────────────────────────
//
// A bucket is what Finesse used to call a category with an allowance. The money
// model underneath is the same — a fill (`allowance`) arrives every period, a
// counter (`spent`) goes up as money leaves, and a carried amount
// (`rolloverBalance`) is what the previous period handed over — but the way it
// is *described* is the other way round: a bucket holds a balance, and the only
// question at the end of a period is what happens to what is left in it.
//
//   keep   The default. Leftovers stay and the next fill lands on top, so the
//          bucket can fill indefinitely. A cap, if set, stops the fill building
//          up beyond a ceiling.
//   empty  Leftovers do not stay. Whatever is positive is let go at the end of
//          the period — released, or passed to another bucket if one is named.
//
// Debt is the same in both. A bucket that closes a period overdrawn starts the
// next one overdrawn: the fill pays the debt off first. "Emptied" has only ever
// meant that *spare* money goes; it never meant that an overspend is forgiven.
//
// Storage keeps the old names (`allowance`, `rolloverBalance`) on purpose — a
// rename would have meant migrating every existing database and every backup
// anyone has taken. They are read through the helpers below, never described to
// the user in the old words.
export const BUCKET_KEEP = 'keep';
export const BUCKET_EMPTY = 'empty';

/** `keep` or `empty`. Rows written before buckets map on `rolloverEnabled`. */
export function getBucketMode(bucket) {
  if (bucket?.bucketMode === BUCKET_KEEP || bucket?.bucketMode === BUCKET_EMPTY) return bucket.bucketMode;
  return bucket?.rolloverEnabled ? BUCKET_KEEP : BUCKET_EMPTY;
}

/**
 * The ceiling the fill may build a keep bucket up to, or null.
 *
 * A cap below one fill would make the bucket start every period with less than
 * its own fill and carry a permanent negative, so it is ignored rather than
 * obeyed — the editor refuses to save one, this keeps an imported file honest.
 */
export function getBucketCap(bucket) {
  if (getBucketMode(bucket) !== BUCKET_KEEP) return null;
  const cap = roundMoney(bucket?.bucketCap);
  const fill = roundMoney(bucket?.allowance);
  return cap > 0 && cap >= fill ? cap : null;
}

/** The bucket a bucket's surplus goes to, if that is a real, different bucket. */
export function getSurplusTarget(bucket, buckets = null) {
  const target = Number(bucket?.surplusTo);
  if (!Number.isFinite(target) || target <= 0 || target === Number(bucket?.id)) return null;
  if (buckets && !buckets.some(other => Number(other.id) === target)) return null;
  return target;
}

/** Money in the bucket right now: what it can spend, less what it has spent. */
export function getBucketBalance(bucket) {
  return roundMoney(getEffectiveAllowance(bucket) - (Number(bucket?.spent) || 0));
}

const clean = (value) => (value === 0 ? 0 : value); // never hand back -0

/**
 * What closing a period does to one bucket. Pure — the database layer applies it.
 *
 * `endBalance` is what the bucket holds as the period ends (this period's fill,
 * plus what was carried in, less everything spent). From it:
 *
 *   · overdrawn            → the debt carries, in either mode
 *   · empty, in credit     → nothing carries; the whole balance is `surplus`
 *   · keep, in credit      → everything carries, up to the cap; only what would
 *                            not fit under the cap is `surplus`
 *
 * `surplus` then goes to `surplusTo` if there is one (`passedOn`) and is
 * otherwise `released` — let go of, which in a budget just means it is no longer
 * spoken for.
 *
 * `temporaryBoost` is left out of the arithmetic as it always was: it is a
 * legacy field, written only by rows older than buckets, and clearing it at the
 * reset is what it was always for.
 */
export function settleBucket(bucket, clearedThisCycle = 0, buckets = null) {
  const mode = getBucketMode(bucket);
  const fill = roundMoney(bucket?.allowance);
  const carriedIn = roundMoney(bucket?.rolloverBalance);
  // A bucket funded by several incomes has its counter cleared piecemeal, one
  // income at a time, so by the final reset `spent` only holds the remainder.
  // `clearedThisCycle` restores the rest, or a keep bucket would over-credit by
  // everything the earlier partial resets already wiped.
  const spent = roundMoney((Number(bucket?.spent) || 0) + (Number(clearedThisCycle) || 0));
  const endBalance = roundMoney(fill + carriedIn - spent);

  let carried = endBalance;
  let surplus = 0;
  if (endBalance > 0) {
    if (mode === BUCKET_EMPTY) {
      carried = 0;
      surplus = endBalance;
    } else {
      const cap = getBucketCap(bucket);
      if (cap != null) {
        carried = Math.min(endBalance, roundMoney(cap - fill));
        surplus = roundMoney(endBalance - carried);
      }
    }
  }

  const target = surplus > 0 ? getSurplusTarget(bucket, buckets) : null;
  return {
    mode,
    fill,
    endBalance: clean(endBalance),
    carried: clean(carried),
    debt: carried < 0 ? roundMoney(-carried) : 0,
    startBalance: clean(roundMoney(fill + carried)),
    surplus,
    passedTo: target,
    passedOn: target != null ? surplus : 0,
    released: target != null ? 0 : surplus,
  };
}

/**
 * What a bucket carries into its next period. Kept under its old name because
 * the reset paths and the budget-config preview both ask exactly this.
 */
export function getRolloverForNextCycle(category, clearedThisCycle = 0) {
  return settleBucket(category, clearedThisCycle).carried;
}

/**
 * Where a bucket is heading if every period looks like the average one.
 *
 * Runs `settleBucket` forward rather than doing arithmetic of its own, so a
 * projection can never disagree with what the real reset will do — cap,
 * emptying and debt all behave in the forecast exactly as they do on the day.
 * Returns the balance at the *start* of each of the next `periods` periods.
 */
export function projectBucketBalances(bucket, averageSpend = 0, periods = 6) {
  const spend = Math.max(0, roundMoney(averageSpend));
  let current = { ...bucket, spent: bucket?.spent || 0 };
  const out = [];
  for (let step = 0; step < periods; step += 1) {
    // The first step finishes the period the bucket is in: it has already spent
    // some of its average, so only the rest is still to come.
    const remainingSpend = step === 0 ? Math.max(spend, Number(bucket?.spent) || 0) : spend;
    const settled = settleBucket({ ...current, spent: remainingSpend }, 0);
    out.push(settled.startBalance);
    current = { ...current, rolloverBalance: settled.carried, spent: 0 };
  }
  return out;
}

/**
 * What the bucket's own numbers say about its future, in words a person acts on.
 * `average` is the typical spend per period (see `getAverageSpendPerPeriod`).
 *
 * Answered by running the real settle forward (`projectBucketBalances`), not by
 * closed-form arithmetic: a cap, an emptying and a debt all interact, and a
 * formula that handles each alone would disagree with the reset the first time
 * two of them met. `periods` counts period-closes from now.
 *
 *   debt          carrying debt; `periods` until a close leaves it paid off
 *   debt-growing  carrying debt that average spending will never clear
 *   draining      a keep bucket spending more than it fills; `periods` until
 *                 it first closes overdrawn
 *   filling       a capped bucket on its way to the cap; `periods` to reach it
 *   capped        at the cap; fills beyond it are passed on or released
 *   growing       a keep bucket gaining on its spending, with nothing to stop it
 *   empties       an emptied bucket: spare money goes at every close
 *   steady        spending about what it fills
 */
export function describeBucketOutlook(bucket, average = 0) {
  const mode = getBucketMode(bucket);
  const fill = roundMoney(bucket?.allowance);
  const spend = Math.max(0, roundMoney(average));
  const balance = getBucketBalance(bucket);
  const cap = getBucketCap(bucket);
  const net = roundMoney(fill - spend);
  const result = { mode, net, kind: 'steady', periods: null, balance, cap };
  const horizon = 240;
  const path = projectBucketBalances(bucket, spend, horizon);
  const firstWhere = (test) => {
    const index = path.findIndex(test);
    return index < 0 ? null : index + 1;
  };

  const carriedDebt = roundMoney(bucket?.rolloverBalance) < 0;
  if (carriedDebt || balance < 0) {
    const cleared = firstWhere(start => start >= fill - 0.005);
    result.kind = cleared ? 'debt' : 'debt-growing';
    result.periods = cleared;
    return result;
  }
  if (mode === BUCKET_EMPTY) {
    result.kind = 'empties';
    return result;
  }
  const dry = firstWhere(start => start < fill - 0.005);
  if (dry && spend > 0) {
    result.kind = 'draining';
    result.periods = dry;
    return result;
  }
  if (cap != null) {
    if (balance >= cap - 0.005) {
      result.kind = 'capped';
      return result;
    }
    const full = firstWhere(start => start >= cap - 0.005);
    if (full) {
      result.kind = 'filling';
      result.periods = full;
      return result;
    }
  }
  if (net > 0.005) result.kind = 'growing';
  return result;
}

/**
 * Average spend per period over the last `windowDays` of the log.
 *
 * Counts a window rather than "the last three cycles" because cycles differ by
 * funding income and a bucket's period is the one thing a caller already has in
 * days. Refunds count against it, as they do everywhere (`getSignedAmount`).
 */
export function getAverageSpendPerPeriod(bucketId, transactions = [], periodDays = AVERAGE_MONTH_DAYS, now = new Date(), windowDays = 90) {
  const end = toValidDate(now) || new Date();
  const from = addDays(end, -windowDays);
  let total = 0;
  for (const tx of transactions) {
    if (Number(tx.categoryId) !== Number(bucketId)) continue;
    const date = toValidDate(tx.date);
    if (!date || date < from || date > end) continue;
    total += getSignedAmount(tx);
  }
  const periods = windowDays / Math.max(1, periodDays);
  return roundMoney(Math.max(0, total) / periods);
}

// Spare budget a category can lend or that's still safe to spend: effective
// allowance minus what's already been spent, never negative.
/** "month", "week" … — what one fill of a bucket is called in a sentence. */
export function getPeriodNoun(freq) {
  return ({ weekly: 'week', fortnightly: 'fortnight', '4weekly': '4 weeks', monthly: 'month' })[freq] || 'period';
}

/** The outlook from `describeBucketOutlook`, in one sentence a person would say. */
export function describeBucketOutlookText(outlook, noun = 'period') {
  if (!outlook) return '';
  const n = outlook.periods;
  const plural = (count) => `${count} ${noun}${count === 1 ? '' : 's'}`;
  switch (outlook.kind) {
    case 'debt': return `Behind by ${fmt(Math.abs(Math.min(0, outlook.balance)))} — clears in ${plural(n)} at your usual spending.`;
    case 'debt-growing': return 'Behind, and your usual spending outruns the fill — the debt keeps growing.';
    case 'empties': return 'Starts fresh every period.';
    case 'draining': return `At your usual spending this runs short in ${plural(n)}.`;
    case 'capped': return `Full — at the ${fmt(outlook.cap)} cap, so new fills pass on.`;
    case 'filling': return `Reaches its ${fmt(outlook.cap)} cap in ${plural(n)}.`;
    case 'growing': return `Grows by about ${fmt(outlook.net)} each ${noun} with no limit.`;
    default: return 'Holds steady at your usual spending.';
  }
}

/**
 * One line of a bucket's history, ready to show.
 * `nameOf(id)` turns a bucket id into a name (or null when it no longer exists).
 * `sign` is +1 when money came in, −1 when it left, 0 for a note with no amount.
 */
export function describeHistoryEntry(entry, nameOf = () => null) {
  const other = entry?.other != null ? nameOf(entry.other) : null;
  const amount = roundMoney(Math.abs(Number(entry?.amount) || 0));
  switch (entry?.type) {
    case 'move-in': return { label: other ? `Moved in from ${other}` : 'Moved in', amount, sign: 1 };
    case 'move-out': return { label: other ? `Moved to ${other}` : 'Taken out', amount, sign: -1 };
    case 'deposit': return { label: entry.note || 'Money added', amount, sign: 1 };
    case 'passed-in': return { label: other ? `Spare from ${other}` : 'Spare passed in', amount, sign: 1 };
    case 'cleared': return { label: 'Carried balance cleared', amount, sign: Number(entry.amount) < 0 ? 1 : -1 };
    case 'close': {
      const carried = roundMoney(entry.carried);
      const parts = [];
      if (carried < 0) parts.push(`${fmt(-carried)} behind carried forward`);
      else if (carried > 0) parts.push(`${fmt(carried)} carried forward`);
      else parts.push('Started fresh');
      if (entry.passedOn > 0) parts.push(`${fmt(entry.passedOn)} passed to ${nameOf(entry.other) || 'another bucket'}`);
      if (entry.released > 0) parts.push(`${fmt(entry.released)} released`);
      return { label: 'Period closed', detail: parts.join(' · '), amount: 0, sign: 0 };
    }
    default: return { label: 'Updated', amount, sign: 0 };
  }
}

/** How a bucket behaves at the end of a period, as one short label. */
export function getBucketModeLabel(bucket) {
  return getBucketMode(bucket) === BUCKET_EMPTY ? 'Empties each period' : 'Keeps filling';
}

/**
 * The few numbers every bucket is read by, worked out once.
 *   available — what the bucket started this period holding (carried + fill)
 *   spent     — taken out of it this period
 *   balance   — what is in it now (negative is debt, and debt always carries)
 */
export function getBucketFigures(bucket) {
  const available = getEffectiveAllowance(bucket);
  const spent = roundMoney(bucket?.spent || 0);
  const balance = getBucketBalance(bucket);
  return { available, spent, balance, debt: balance < 0, cap: getBucketCap(bucket), mode: getBucketMode(bucket) };
}

/** "£120 each month · empties" — the rule of a bucket, in a line. */
export function describeBucketRule(bucket, freq = 'monthly') {
  const fill = `${fmt(bucket?.allowance || 0)} each ${getPeriodNoun(freq)}`;
  if (getBucketMode(bucket) === BUCKET_EMPTY) return `${fill} · empties`;
  const cap = getBucketCap(bucket);
  return cap ? `${fill} · up to ${fmt(cap)}` : `${fill} · no limit`;
}

export function getCategorySpare(category) {
  return roundMoney(Math.max(0, getEffectiveAllowance(category) - (Number(category?.spent) || 0)));
}

export function normalizeIncomeAllocations(allocations = []) {
  if (!Array.isArray(allocations)) return [];
  return allocations
    .map(a => ({
      incomeId: Number(a.incomeId),
      percent: Math.round((Number(a.percent) || 0) * 100) / 100,
    }))
    .filter(a => Number.isFinite(a.incomeId) && a.percent > 0)
    .reduce((acc, allocation) => {
      const existing = acc.find(a => a.incomeId === allocation.incomeId);
      if (existing) {
        existing.percent = roundMoney(existing.percent + allocation.percent);
      } else {
        acc.push(allocation);
      }
      return acc;
    }, []);
}

export function getAllocationPercentTotal(allocations = []) {
  return roundMoney(normalizeIncomeAllocations(allocations).reduce((sum, a) => sum + a.percent, 0));
}

export function getCategoryIncomeAllocationAmount(category, incomeId) {
  const allocation = normalizeIncomeAllocations(category?.incomeAllocations)
    .find(a => a.incomeId === Number(incomeId));
  if (!allocation) return 0;
  return roundMoney((Number(category?.allowance) || 0) * allocation.percent / 100);
}

export function getIncomeAllocationUsage(incomes = [], categories = [], excludeCategoryId = null) {
  const usage = Object.fromEntries(incomes.map(income => [String(income.id), 0]));

  for (const category of categories) {
    if (excludeCategoryId != null && category.id === excludeCategoryId) continue;
    for (const allocation of normalizeIncomeAllocations(category.incomeAllocations)) {
      const key = String(allocation.incomeId);
      if (!(key in usage)) continue;
      usage[key] = roundMoney(usage[key] + ((Number(category.allowance) || 0) * allocation.percent / 100));
    }
  }

  return usage;
}

export function getPacedAllowanceConfig(category) {
  const enabled = Boolean(category?.pacedAllowanceEnabled || category?.dailyAllowanceEnabled);
  if (!enabled) return null;

  const amount = roundMoney(category.pacedAllowanceAmount ?? category.dailyAllowanceAmount);
  if (!(amount > 0)) return null;

  return {
    amount,
    interval: Math.max(1, Number(category.pacedAllowanceInterval) || 1),
    unit: category.pacedAllowanceUnit || 'day',
  };
}

export function getPacedAllowanceIntervalDays(interval = 1, unit = 'day', date = new Date()) {
  const amount = Math.max(1, Number(interval) || 1);
  if (unit === 'week') return amount * 7;
  if (unit === 'month') return amount * getDaysInMonth(date);
  return amount;
}

/**
 * Returns the number of days in one income reset cycle.
 * Defaults to the current calendar-month length when the frequency is monthly
 * or unrecognised.
 */
export function getIncomeCycleDays(resetFrequency, date = new Date()) {
  switch (resetFrequency) {
    case 'weekly':      return 7;
    case 'fortnightly': return 14;
    case '4weekly':     return 28;
    case 'monthly':
    default:            return getDaysInMonth(date);
  }
}

/**
 * Average (calendar-independent) length of one reset cycle in days.
 *
 * Unlike `getIncomeCycleDays`, monthly resolves to 365.25/12 rather than the
 * length of a specific month. Use this when converting amounts *between*
 * periods, where anchoring to one particular month would skew the result.
 */
export function getIncomeCycleAverageDays(resetFrequency) {
  switch (resetFrequency) {
    case 'weekly':      return 7;
    case 'fortnightly': return 14;
    case '4weekly':     return 28;
    case 'monthly':
    default:            return AVERAGE_MONTH_DAYS;
  }
}

export function getIncomeFrequency(income) {
  return income?.resetFrequency || (income?.payDayOfMonth ? 'monthly' : 'monthly');
}

const PERIOD_DAYS = { day: 1, week: 7, fortnight: 14, month: AVERAGE_MONTH_DAYS, year: 365.25 };

export function getPeriodDays(period = 'month') {
  return PERIOD_DAYS[period] ?? AVERAGE_MONTH_DAYS;
}

/** What one income is worth per day, whatever its pay frequency. */
export function getIncomeDailyRate(income) {
  const amount = Number(income?.amount) || 0;
  if (amount <= 0) return 0;
  return amount / getIncomeCycleAverageDays(getIncomeFrequency(income));
}

/** A single income expressed over an arbitrary period. */
export function getIncomeForPeriod(income, period = 'month') {
  return roundMoney(getIncomeDailyRate(income) * getPeriodDays(period));
}

/**
 * Total income across every source, normalised to one period.
 *
 * Summing `income.amount` directly is wrong whenever pay frequencies differ —
 * a weekly £200 and a monthly £2,000 are not £2,200 of anything. This converts
 * each source to a daily rate first. Monthly-only setups are unaffected.
 */
export function getNormalisedIncomeTotal(incomes = [], period = 'month') {
  return roundMoney(
    incomes.reduce((sum, income) => sum + getIncomeDailyRate(income) * getPeriodDays(period), 0)
  );
}

/** True when income sources don't all share one pay frequency. */
export function hasMixedIncomeFrequencies(incomes = []) {
  const freqs = new Set(incomes.filter(i => (Number(i?.amount) || 0) > 0).map(getIncomeFrequency));
  return freqs.size > 1;
}

/**
 * One category's allowance normalised to a period.
 *
 * A category's `allowance` is denominated in the cycle of whichever income
 * funds it — a category funded by a weekly wage holds a *weekly* allowance.
 * Allowances must therefore be converted the same way incomes are before the
 * two can be compared.
 */
export function getNormalisedCategoryAllowance(category, incomes = [], period = 'month') {
  const allowance = Number(category?.allowance) || 0;
  if (allowance === 0) return 0;

  const targetDays = getPeriodDays(period);
  const incomeMap = new Map(incomes.map(income => [Number(income.id), income]));
  const allocations = normalizeIncomeAllocations(category.incomeAllocations)
    .filter(allocation => incomeMap.has(allocation.incomeId));

  // Unfunded / legacy categories are monthly by convention.
  if (!allocations.length) {
    const cycleDays = getIncomeCycleAverageDays(category?.resetFrequency || 'monthly');
    return roundMoney(allowance * (targetDays / cycleDays));
  }

  let total = 0;
  for (const allocation of allocations) {
    const cycleDays = getIncomeCycleAverageDays(getIncomeFrequency(incomeMap.get(allocation.incomeId)));
    total += (allowance * allocation.percent / 100) * (targetDays / cycleDays);
  }
  return roundMoney(total);
}

/** Total category allowance normalised to one period. */
export function getNormalisedAllowanceTotal(categories = [], incomes = [], period = 'month') {
  return roundMoney(
    categories.reduce((sum, category) => sum + getNormalisedCategoryAllowance(category, incomes, period), 0)
  );
}

/**
 * Income not yet committed to any category, measured per pay cycle.
 *
 * Computed per source (each income's own amount minus what categories draw
 * from it) rather than by subtracting one mixed-frequency total from another,
 * which silently over- or under-states the free pool whenever pay frequencies
 * differ. This is the pool a temporary top-up can safely draw on.
 */
export function getUnallocatedIncomeTotal(incomes = [], categories = []) {
  const usage = getIncomeAllocationUsage(incomes, categories);
  return roundMoney(
    incomes.reduce((sum, income) => (
      sum + Math.max(0, roundMoney((Number(income.amount) || 0) - (usage[String(income.id)] || 0)))
    ), 0)
  );
}

/**
 * Total allowance for one income reset cycle given a repeating spend rate.
 * Pass `cycleDays` to use the income cycle length instead of the calendar month.
 */
export function getPacedAllowanceMonthlyTotal(amount, interval = 1, unit = 'day', date = new Date(), cycleDays = null) {
  const intervalDays = getPacedAllowanceIntervalDays(interval, unit, date);
  const periodDays = cycleDays != null ? cycleDays : getDaysInMonth(date);
  return roundMoney((Number(amount) || 0) * (periodDays / intervalDays));
}

export function formatPacedAllowancePeriod(interval = 1, unit = 'day') {
  const amount = Math.max(1, Number(interval) || 1);
  if (amount === 1) {
    if (unit === 'week') return 'week';
    if (unit === 'month') return 'month';
    return 'day';
  }
  if (unit === 'week') return `${amount} weeks`;
  if (unit === 'month') return `${amount} months`;
  return `${amount} days`;
}

/**
 * Real-time pace status for a paced-allowance category.
 * Pass `cycleDays` (from `getIncomeCycleDays`) to track against the income
 * reset cycle instead of the calendar month.  When cycleDays is provided,
 * `category.lastReset` is used to determine how far into the cycle we are.
 */
export function getPacedAllowanceStatus(category, date = new Date(), cycleDays = null) {
  const config = getPacedAllowanceConfig(category);
  if (!config) return null;

  const day = getDate(date);
  const daysInMonth = getDaysInMonth(date);
  const intervalDays = getPacedAllowanceIntervalDays(config.interval, config.unit, date);
  const allowance = roundMoney(category.allowance || getPacedAllowanceMonthlyTotal(config.amount, config.interval, config.unit, date, cycleDays));
  const spent = roundMoney(category.spent || 0);

  let allowedToDate, daysRemaining;
  if (cycleDays != null && category.lastReset) {
    const daysSinceReset = Math.max(0, differenceInDays(startOfDay(date), startOfDay(new Date(category.lastReset))));
    allowedToDate = roundMoney(allowance * Math.min(1, daysSinceReset / cycleDays));
    daysRemaining = Math.max(1, cycleDays - daysSinceReset);
  } else {
    allowedToDate = roundMoney(allowance * (day / daysInMonth));
    daysRemaining = Math.max(1, daysInMonth - day + 1);
  }

  const paceBalance = roundMoney(allowedToDate - spent);
  const remaining = roundMoney(allowance - spent);
  const periodsRemaining = Math.max(1, daysRemaining / intervalDays);

  return {
    amount: config.amount,
    interval: config.interval,
    unit: config.unit,
    intervalDays,
    periodLabel: formatPacedAllowancePeriod(config.interval, config.unit),
    allowedToDate,
    paceBalance,
    remaining,
    daysRemaining,
    availablePerDay: roundMoney(remaining / daysRemaining),
    availablePerPeriod: roundMoney(remaining / periodsRemaining),
  };
}

// "today" and "this week" read better on a 10px tag than "day" and "week", and
// a pace that repeats every 3 days has no natural word at all.
function pacedPeriodScope(interval = 1, unit = 'day') {
  if (Math.max(1, Number(interval) || 1) !== 1) return 'this period';
  if (unit === 'week') return 'this week';
  if (unit === 'month') return 'this month';
  return 'today';
}

/**
 * What is left of the *current* repeat period for a paced category.
 *
 * `getPacedAllowanceStatus` answers "how am I doing against this cycle" — a
 * whole month at a time. This answers the smaller question a pace was set up to
 * ask: of the £5 I gave myself for today, how much is still there?
 *
 * Periods tile forward from the start of the cycle funding the category rather
 * than from the calendar, so a category paid on a Monday starts its weeks on a
 * Monday. The last one is normally a stub — a 31-day cycle holds four whole
 * weeks and three days — and its allowance is prorated to the days it actually
 * covers: offering a full week's money for the three days before pay day would
 * invite exactly the overspend a pace exists to prevent.
 *
 * Spend is read from the transaction log rather than `category.spent`, which is
 * a per-cycle counter and cannot answer a question about part of a cycle.
 * Refunds credit back through `getSignedAmount`.
 *
 * Returns null for a category with no pace, or with no usable cycle.
 */
export function getPacedPeriodStatus(category, transactions = [], cycle = null, now = new Date()) {
  const config = getPacedAllowanceConfig(category);
  if (!config) return null;

  const cycleStart = toValidDate(cycle?.start);
  const cycleEnd = toValidDate(cycle?.end);
  if (!cycleStart || !cycleEnd) return null;

  const firstStart = startOfDay(cycleStart);
  const lastEnd = startOfDay(cycleEnd);
  if (!(lastEnd > firstStart)) return null;

  const today = startOfDay(now);
  let start = firstStart;
  let end = startOfDay(addRecurringInterval(start, config.unit, config.interval));
  let guard = 0;
  while (end <= today && end < lastEnd && guard < 400) {
    start = end;
    end = startOfDay(addRecurringInterval(start, config.unit, config.interval));
    guard += 1;
  }
  if (end > lastEnd) end = lastEnd;

  const intervalDays = getPacedAllowanceIntervalDays(config.interval, config.unit, start);
  const days = Math.max(1, differenceInDays(end, start));
  const allowance = roundMoney(config.amount * Math.min(1, days / intervalDays));

  const spent = roundMoney(transactions.reduce((total, transaction) => {
    if (Number(transaction?.categoryId) !== Number(category?.id)) return total;
    const date = toValidDate(transaction?.date);
    if (!date || date < start || date >= end) return total;
    return total + getSignedAmount(transaction);
  }, 0));

  return {
    start,
    end,
    days,
    intervalDays,
    amount: config.amount,
    allowance,
    spent,
    left: roundMoney(allowance - spent),
    prorated: days < intervalDays,
    periodLabel: formatPacedAllowancePeriod(config.interval, config.unit),
    scopeLabel: pacedPeriodScope(config.interval, config.unit),
  };
}

// ── Formula evaluation ───────────────────────────────────────────────────────

/**
 * Tokenise an arithmetic expression.
 *
 * Returns null on any character that isn't part of the arithmetic grammar, so
 * an unsubstituted `$Var`, `{Income}` or `[Category]` token fails here rather
 * than being silently coerced.
 */
function tokenizeArithmetic(input) {
  const tokens = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') { i += 1; continue; }

    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '(' || ch === ')') {
      tokens.push({ type: ch });
      i += 1;
      continue;
    }

    // Numbers, including the leading-dot form the app's own formulas use (`.416`).
    if ((ch >= '0' && ch <= '9') || ch === '.') {
      let j = i;
      let seenDot = false;
      while (j < input.length) {
        const c = input[j];
        if (c >= '0' && c <= '9') { j += 1; continue; }
        if (c === '.' && !seenDot) { seenDot = true; j += 1; continue; }
        break;
      }
      const text = input.slice(i, j);
      const value = Number(text);
      if (text === '.' || !Number.isFinite(value)) return null;
      tokens.push({ type: 'number', value });
      i = j;
      continue;
    }

    return null;
  }

  return tokens;
}

/**
 * Evaluate an arithmetic expression by recursive descent.
 *
 * Deliberately a real parser rather than a regex plus `Function()`: precedence
 * has to be right for the chained residual formulas (`a - b/12 - c*3.33`), and
 * building a function from user text is exactly the kind of thing a PWA's
 * content-security policy should be free to forbid.
 *
 *   expression := term (('+' | '-') term)*
 *   term       := factor (('*' | '/') factor)*
 *   factor     := ('+' | '-') factor | primary
 *   primary    := number | '(' expression ')'
 *
 * Returns a finite number, or null if the text isn't a well-formed expression.
 */
export function evaluateArithmetic(input) {
  if (typeof input !== 'string') return null;
  const tokens = tokenizeArithmetic(input);
  if (!tokens || tokens.length === 0) return null;

  let pos = 0;
  const peek = () => tokens[pos];
  let failed = false;

  const parseExpression = () => {
    let left = parseTerm();
    if (failed) return 0;
    while (peek() && (peek().type === '+' || peek().type === '-')) {
      const op = tokens[pos].type;
      pos += 1;
      const right = parseTerm();
      if (failed) return 0;
      left = op === '+' ? left + right : left - right;
    }
    return left;
  };

  const parseTerm = () => {
    let left = parseFactor();
    if (failed) return 0;
    while (peek() && (peek().type === '*' || peek().type === '/')) {
      const op = tokens[pos].type;
      pos += 1;
      const right = parseFactor();
      if (failed) return 0;
      left = op === '*' ? left * right : left / right;
    }
    return left;
  };

  const parseFactor = () => {
    const token = peek();
    if (!token) { failed = true; return 0; }
    if (token.type === '-') { pos += 1; return -parseFactor(); }
    if (token.type === '+') { pos += 1; return parseFactor(); }
    return parsePrimary();
  };

  const parsePrimary = () => {
    const token = peek();
    if (!token) { failed = true; return 0; }
    if (token.type === 'number') { pos += 1; return token.value; }
    if (token.type === '(') {
      pos += 1;
      const value = parseExpression();
      if (failed) return 0;
      if (!peek() || peek().type !== ')') { failed = true; return 0; }
      pos += 1;
      return value;
    }
    failed = true;
    return 0;
  };

  const result = parseExpression();
  if (failed || pos !== tokens.length) return null;
  if (typeof result !== 'number' || !Number.isFinite(result)) return null;
  return roundMoney(result);
}

// Reasons a formula can fail to produce a number. The importer surfaces these
// verbatim, so a rejected config says *which* token was wrong rather than only
// that something was.
export const FORMULA_OK = 'ok';
export const FORMULA_EMPTY = 'empty';
export const FORMULA_UNDEFINED_VARIABLE = 'undefined-variable';
export const FORMULA_UNDEFINED_INCOME = 'undefined-income';
export const FORMULA_UNDEFINED_CATEGORY = 'undefined-category';
export const FORMULA_INVALID = 'invalid-expression';

/**
 * Evaluate a formula and say why it failed, if it did.
 *
 * `evaluateFormula` is the value-or-null wrapper over this; callers that have
 * to explain a failure to the user (the config importer) use this instead.
 *
 * Returns { value, status, token } — `token` names the offending reference
 * when the failure is an unresolved one.
 */
export function evaluateFormulaDetailed(formula, variables = [], categories = [], incomes = []) {
  if (!formula || typeof formula !== 'string' || !formula.trim()) {
    return { value: null, status: FORMULA_EMPTY, token: null };
  }

  let expr = formula;

  // Longest name first, so `$AnnualBills` isn't half-eaten by a `$Annual`, and
  // the negative lookahead stops `$Bill` matching inside `$Bills`.
  const varsSorted = [...variables].filter(v => v?.name).sort((a, b) => b.name.length - a.name.length);
  for (const v of varsSorted) {
    const escaped = String(v.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expr = expr.replace(new RegExp(`\\$${escaped}(?![a-zA-Z0-9_])`, 'g'), `(${Number(v.value) || 0})`);
  }

  const incomesSorted = [...incomes].filter(i => i?.name).sort((a, b) => b.name.length - a.name.length);
  for (const i of incomesSorted) {
    const escaped = String(i.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expr = expr.replace(new RegExp(`\\{${escaped}\\}`, 'g'), `(${Number(i.amount) || 0})`);
  }

  // Only plain-number categories can be referenced — a formula referring to
  // another formula would need an evaluation order this doesn't define.
  const plainCats = categories.filter(c => c?.name && !c.allowanceFormula);
  const catsSorted = [...plainCats].sort((a, b) => b.name.length - a.name.length);
  for (const c of catsSorted) {
    const escaped = String(c.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expr = expr.replace(new RegExp(`\\[${escaped}\\]`, 'g'), `(${Number(c.allowance) || 0})`);
  }

  // Anything left inside a sigil never resolved. Name it rather than reporting
  // a generic parse failure — "references $Nonexistent" is actionable.
  const leftoverVar = expr.match(/\$([A-Za-z0-9_]*)/);
  if (leftoverVar) {
    return { value: null, status: FORMULA_UNDEFINED_VARIABLE, token: `$${leftoverVar[1]}` };
  }
  const leftoverIncome = expr.match(/\{([^}]*)\}/);
  if (leftoverIncome) {
    return { value: null, status: FORMULA_UNDEFINED_INCOME, token: `{${leftoverIncome[1]}}` };
  }
  const leftoverCategory = expr.match(/\[([^\]]*)\]/);
  if (leftoverCategory) {
    return { value: null, status: FORMULA_UNDEFINED_CATEGORY, token: `[${leftoverCategory[1]}]` };
  }

  const value = evaluateArithmetic(expr);
  if (value === null) return { value: null, status: FORMULA_INVALID, token: null };
  return { value, status: FORMULA_OK, token: null };
}

/**
 * Evaluate a formula string with variable, income and category substitutions.
 * - $varName    → variable.value
 * - {IncomeName}→ income.amount
 * - [CatName]   → category.allowance (non-formula categories only)
 * Returns a number rounded to 2dp, or null on any error.
 */
export function evaluateFormula(formula, variables = [], categories = [], incomes = []) {
  return evaluateFormulaDetailed(formula, variables, categories, incomes).value;
}

/**
 * The allowance a category should be holding, from whatever derives it.
 *
 * Returns `null` when nothing does — a plain typed amount, or a formula whose
 * references don't resolve — meaning "leave the stored allowance alone".
 *
 * There is exactly one of these because there can only be one answer. Pacing
 * and a formula both *derive* an allowance, and when a category carried both
 * they were applied by two separate effects that each overwrote the other, so
 * the stored allowance flipped between the two values forever, a write per
 * flip. Precedence has to live in one place, and this is it.
 *
 * Pacing wins, because that is what the category editor already does:
 * `allowanceValue = pacedAllowanceEnabled ? pacedMonthlyAllowance : …`, and it
 * clears `allowanceFormula` when pacing is switched on. Any other order here
 * would make opening a category and saving it change its allowance.
 */
export function resolveCategoryAllowance(category, { variables = [], categories = [], incomes = [] } = {}) {
  const pace = getPacedAllowanceConfig(category);

  if (pace) {
    // The pace is per income cycle, not per calendar month, so a £5/day
    // category funded weekly is £35 — not £150. Resolution needs the funding
    // income, and `incomes` can still be empty while the query settles: with
    // allocations that resolve to nothing, the cycle length is unknown rather
    // than monthly, and a guess written now is a wrong allowance on screen.
    const allocations = normalizeIncomeAllocations(category.incomeAllocations);
    const funding = allocations
      .map(allocation => incomes.find(income => Number(income.id) === allocation.incomeId))
      .filter(Boolean);
    if (allocations.length && !funding.length) return null;

    const frequencies = [...new Set(funding.map(income => income.resetFrequency).filter(Boolean))];
    // Several funding incomes on different frequencies have no single cycle to
    // pace against, so the calendar month stands in — same as no funding at all.
    const cycleDays = frequencies.length === 1 ? getIncomeCycleDays(frequencies[0]) : null;
    return getPacedAllowanceMonthlyTotal(pace.amount, pace.interval, pace.unit, undefined, cycleDays);
  }

  if (category?.allowanceFormula) {
    return evaluateFormula(category.allowanceFormula, variables, categories, incomes);
  }

  return null;
}

// ── Budget cycles ────────────────────────────────────────────────────────────

/**
 * The current budget cycle for one category.
 *
 * A category's spend counter is zeroed by whichever income funds it, so its
 * cycle is the income's — not the account-wide `settings` schedule, which only
 * ever matched single-monthly-income setups. Resolution order:
 *   1. the soonest-resetting income that funds this category
 *   2. the category's own legacy `resetFrequency`
 *   3. the account `settings` schedule
 *
 * Returns { start, end, freq, days, elapsed, remaining }.
 */
export function getCategoryCycle(category, incomes = [], settings = null, now = new Date()) {
  const today = startOfDay(now);
  const incomeMap = new Map(incomes.map(income => [Number(income.id), income]));

  const advancePast = (freq, payDay, base) => {
    let next = calcNextReset(freq, payDay, base);
    let guard = 0;
    while (next <= today && guard < 240) {
      next = calcNextReset(freq, payDay, next);
      guard += 1;
    }
    return next;
  };

  let end = null;
  let freq = null;

  for (const allocation of normalizeIncomeAllocations(category?.incomeAllocations)) {
    const income = incomeMap.get(allocation.incomeId);
    if (!income || income.holdActive) continue;
    const incomeFreq = income.resetFrequency || (income.payDayOfMonth ? 'monthly' : null);
    if (!incomeFreq) continue;

    const base = toValidDate(income.lastPaid) || today;
    const next = advancePast(incomeFreq, income.payDayOfMonth, base);
    if (!end || next < end) {
      end = next;
      freq = incomeFreq;
    }
  }

  if (!end && category?.resetFrequency) {
    const base = toValidDate(category.lastReset) || today;
    end = advancePast(category.resetFrequency, category.payDayOfMonth, base);
    freq = category.resetFrequency;
  }

  if (!end) {
    const scheduled = getEffectiveNextReset(settings);
    const scheduledDate = scheduled ? toValidDate(scheduled.date || scheduled) : null;
    end = scheduledDate || addMonths(today, 1);
    freq = 'monthly';
  }

  end = startOfDay(end);

  const lastReset = toValidDate(category?.lastReset);
  const start = lastReset
    ? startOfDay(lastReset)
    : startOfDay(addDays(end, -Math.round(getIncomeCycleAverageDays(freq))));

  const days = Math.max(1, differenceInDays(end, start));
  const elapsed = Math.max(0, Math.min(days, differenceInDays(today, start)));

  return { start, end, freq, days, elapsed, remaining: Math.max(0, days - elapsed) };
}

// ── Transactions ─────────────────────────────────────────────────────────────

export const TX_EXPENSE = 'expense';
export const TX_REFUND = 'refund';

/**
 * A transaction's effect on spend, signed.
 *
 * `amount` is always stored positive and `type` carries the direction, so a
 * refund reduces the category's spend and credits the account. Anything that
 * totals transactions must go through this, or refunds get counted as spend.
 */
export function getSignedAmount(transaction) {
  const amount = Math.abs(Number(transaction?.amount) || 0);
  return roundMoney(transaction?.type === TX_REFUND ? -amount : amount);
}

export function isRefund(transaction) {
  return transaction?.type === TX_REFUND;
}

// ── Fast capture: merchant memory & rules ────────────────────────────────────

/** The label a transaction is remembered by — explicit merchant, else its note. */
export function getTransactionMerchant(transaction) {
  return String(transaction?.merchant || transaction?.note || '').trim();
}

/**
 * Places you've spent before, most useful first.
 *
 * Ranked by frequency then recency, so the shop you visit weekly outranks the
 * one you visited once yesterday. Each entry carries the category you last
 * used, which is what makes one-tap categorisation possible.
 */
export function getMerchantSuggestions(transactions = [], query = '', limit = 6) {
  const search = String(query || '').trim().toLowerCase();
  const byMerchant = new Map();

  for (const tx of transactions) {
    const label = getTransactionMerchant(tx);
    if (!label) continue;

    const key = label.toLowerCase();
    const date = toValidDate(tx.date);
    const existing = byMerchant.get(key);

    if (!existing) {
      byMerchant.set(key, {
        label, count: 1, lastDate: date, lastCategoryId: tx.categoryId, lastAmount: Number(tx.amount) || 0,
      });
      continue;
    }

    existing.count += 1;
    if (date && (!existing.lastDate || date > existing.lastDate)) {
      existing.lastDate = date;
      existing.lastCategoryId = tx.categoryId;
      existing.lastAmount = Number(tx.amount) || 0;
    }
  }

  return [...byMerchant.values()]
    .filter(entry => !search || entry.label.toLowerCase().includes(search))
    .sort((a, b) => (
      b.count - a.count
      || (b.lastDate?.getTime() || 0) - (a.lastDate?.getTime() || 0)
      || a.label.localeCompare(b.label)
    ))
    .slice(0, limit);
}

/**
 * First rule whose match text appears in `text`, or null.
 * Rules are expected pre-sorted by priority (see `getRules` in db.js).
 */
export function matchRule(text, rules = []) {
  const haystack = String(text || '').toLowerCase();
  if (!haystack) return null;
  return rules.find(rule => {
    const needle = String(rule?.match || '').trim().toLowerCase();
    return needle && haystack.includes(needle);
  }) || null;
}

/**
 * Best guess at the category for a note, and why.
 *
 * Explicit rules win over learned history: a rule is something the user stated,
 * history is only inference. Returns null when there's nothing to go on, so
 * callers can leave the current selection alone rather than guessing wildly.
 */
export function suggestCategoryForNote(text, { rules = [], transactions = [], categories = [] } = {}) {
  const label = String(text || '').trim();
  if (!label) return null;

  const validCategory = (id) => categories.some(cat => Number(cat.id) === Number(id));

  const rule = matchRule(label, rules);
  if (rule && validCategory(rule.categoryId)) {
    return { categoryId: Number(rule.categoryId), source: 'rule', match: rule.match };
  }

  const lower = label.toLowerCase();
  const [best] = getMerchantSuggestions(transactions, '', Infinity)
    .filter(entry => entry.label.toLowerCase() === lower || entry.label.toLowerCase().startsWith(lower));

  if (best && validCategory(best.lastCategoryId)) {
    return {
      categoryId: Number(best.lastCategoryId),
      source: 'history',
      match: best.label,
      lastAmount: best.lastAmount,
    };
  }

  return null;
}

/** Every distinct tag in use, alphabetically — for filter chips and autocomplete. */
export function getAllTags(transactions = []) {
  const tags = new Set();
  for (const tx of transactions) {
    if (!Array.isArray(tx?.tags)) continue;
    for (const tag of tx.tags) {
      const clean = String(tag || '').trim();
      if (clean) tags.add(clean);
    }
  }
  return [...tags].sort((a, b) => a.localeCompare(b));
}

/** Normalise free-text tag entry: trimmed, de-duplicated, no empties. */
export function normaliseTags(input) {
  const list = Array.isArray(input) ? input : String(input || '').split(',');
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const tag = String(raw || '').trim().replace(/^#/, '');
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

// ── Forecasting ──────────────────────────────────────────────────────────────

/**
 * Daily burn rate per category, based on amount spent and days elapsed in that
 * category's own cycle.
 */
export function getDailyBurnRate(categories = [], settings, incomes = [], now = new Date()) {
  const rates = {};
  for (const cat of categories) {
    const { elapsed } = getCategoryCycle(cat, incomes, settings, now);
    rates[cat.id] = (Number(cat.spent) || 0) / Math.max(1, elapsed);
  }
  return rates;
}

/**
 * Projected spend by the end of the current cycle, per category.
 */
export function getProjectedSpend(categories = [], settings, incomes = [], now = new Date()) {
  const projected = {};
  for (const cat of categories) {
    const { elapsed, days } = getCategoryCycle(cat, incomes, settings, now);
    const rate = (Number(cat.spent) || 0) / Math.max(1, elapsed);
    projected[cat.id] = roundMoney(rate * days);
  }
  return projected;
}

/**
 * Total upcoming subscription charges for a category within the current budget period.
 * Counts every recurrence from each active subscription's nextDueAt until the next reset.
 */
export function getUpcomingSubscriptionCost(subscriptions = [], categoryId, settings, now = new Date(), cycleEnd = null) {
  // Prefer the caller's cycle end (from getCategoryCycle) — it follows the
  // funding income. Falling back to `settings` only matters for legacy setups.
  let nextReset = cycleEnd ? toValidDate(cycleEnd) : null;
  if (!nextReset) {
    const nextResetResult = getEffectiveNextReset(settings);
    if (!nextResetResult) return 0;
    nextReset = toValidDate(nextResetResult.date || nextResetResult);
    if (!nextReset) return 0;
  }
  nextReset = startOfDay(nextReset);

  const catSubs = subscriptions.filter(s =>
    Number(s.categoryId) === Number(categoryId) && s.active !== false
  );

  let total = 0;
  for (const sub of catSubs) {
    if (!sub.nextDueAt) continue;
    let due = startOfDay(new Date(sub.nextDueAt));
    let guard = 0;
    while (due < nextReset && guard < 60) {
      total += Number(sub.amount) || 0;
      due = addRecurringInterval(due, sub.intervalUnit || 'month', sub.interval || 1);
      guard++;
    }
  }

  return roundMoney(total);
}

/**
 * For a wishlist item, determine:
 * - canAffordNow: combined leftover across assigned categories >= item price
 * - daysUntil: if not now, how many days until burn rate frees enough
 * - shortfall: how much more is needed
 */
export function wishlistAffordability(item, categories, settings, incomes = []) {
  const catMap = Object.fromEntries(categories.map(c => [c.id, c]));
  const assignedIds = item.categoryIds || [];

  if (!assignedIds.length) return { canAffordNow: false, daysUntil: null, shortfall: item.price, combinedLeftover: 0 };

  const assigned = assignedIds.map(id => catMap[id]).filter(Boolean);
  const combinedLeftover = assigned.reduce((sum, cat) => {
    return sum + Math.max(0, getEffectiveAllowance(cat) - (cat.spent || 0));
  }, 0);

  const canAffordNow = combinedLeftover >= item.price;

  if (canAffordNow) return { canAffordNow: true, daysUntil: 0, shortfall: 0, combinedLeftover };

  const shortfall = item.price - combinedLeftover;

  // Reset timing follows the funding income of the assigned categories, not the
  // account-wide schedule. Use the soonest — that's when money first frees up.
  const cycles = assigned.map(cat => getCategoryCycle(cat, incomes, settings));
  const soonest = cycles.reduce((best, cycle) => (!best || cycle.end < best.end ? cycle : best), null);
  const resetDays = soonest ? soonest.remaining : daysUntilReset(settings);
  const cycleDays = soonest ? soonest.days : 30;

  // Estimate: a reset restores allowances, so if the price fits inside one
  // cycle's total allowance it becomes affordable at the next reset.
  const totalAllowance = assigned.reduce((sum, cat) => sum + (cat.allowance || 0), 0);

  if (item.price <= totalAllowance) {
    return { canAffordNow: false, daysUntil: resetDays, shortfall, combinedLeftover, afterReset: true };
  }

  if (totalAllowance <= 0) return { canAffordNow: false, daysUntil: null, shortfall, combinedLeftover };

  const periodsNeeded = Math.ceil(item.price / totalAllowance);
  const daysUntil = (resetDays || 0) + (periodsNeeded - 1) * cycleDays;

  return { canAffordNow: false, daysUntil, shortfall, combinedLeftover, periodsNeeded };
}

/**
 * The one number the app never had: how much is actually free to spend.
 *
 * Per category: spare budget, minus subscriptions still due before its reset,
 * spread across the days left in its own cycle. Summed across categories and
 * reported over three horizons. `goalCommitment` (savings still to be set
 * aside this cycle) is deducted proportionally.
 */
export function getSafeToSpend({
  categories = [],
  incomes = [],
  subscriptions = [],
  settings = null,
  goalCommitment = 0,
  now = new Date(),
} = {}) {
  let perDay = 0;
  let week = 0;
  let toReset = 0;
  let committedSubscriptions = 0;
  let nextReset = null;
  let daysToReset = null;

  for (const cat of categories) {
    const cycle = getCategoryCycle(cat, incomes, settings, now);
    const spare = getCategorySpare(cat);
    const subs = getUpcomingSubscriptionCost(subscriptions, cat.id, settings, now, cycle.end);

    committedSubscriptions = roundMoney(committedSubscriptions + Math.min(subs, spare));

    const available = Math.max(0, roundMoney(spare - subs));
    const daysLeft = Math.max(1, cycle.remaining);
    const dailyRate = available / daysLeft;

    perDay += dailyRate;
    week += dailyRate * Math.min(7, daysLeft);
    toReset += available;

    if (!nextReset || cycle.end < nextReset) {
      nextReset = cycle.end;
      daysToReset = cycle.remaining;
    }
  }

  const committedGoals = Math.min(Math.max(0, roundMoney(goalCommitment)), roundMoney(toReset));
  const ratio = toReset > 0 ? Math.max(0, (toReset - committedGoals) / toReset) : 0;

  return {
    today: roundMoney(perDay * ratio),
    week: roundMoney(week * ratio),
    toReset: roundMoney(toReset - committedGoals),
    committedSubscriptions,
    committedGoals,
    nextReset,
    daysToReset,
  };
}

/**
 * Build monthly spend history per category for chart.
 * Aggregates transactions by month.
 */
export function buildMonthlyHistory(transactions, categories, monthCount = 6) {
  const catMap = Object.fromEntries(categories.map(c => [c.id, c.name]));
  const byMonth = new Map();

  for (const tx of transactions) {
    const date = toValidDate(tx.date);
    if (!date) continue;

    // Bucket on a sortable key: callers pass transactions in varying orders, so
    // relying on insertion order silently returned the wrong six months.
    const sortKey = format(date, 'yyyy-MM');
    if (!byMonth.has(sortKey)) byMonth.set(sortKey, { sortKey, month: format(date, 'MMM yy') });

    const bucket = byMonth.get(sortKey);
    const catName = catMap[tx.categoryId] || 'Other';
    bucket[catName] = roundMoney((bucket[catName] || 0) + getSignedAmount(tx));
  }

  return [...byMonth.values()]
    .sort((a, b) => a.sortKey.localeCompare(b.sortKey))
    .slice(-monthCount)
    .map(row => {
      const chartRow = { ...row };
      delete chartRow.sortKey;
      return chartRow;
    });
}

/**
 * Projected balance at the end of one period: income for that period minus
 * projected spend over the same period.
 *
 * Both sides are normalised to `period` first. Categories on different cycles
 * have projections denominated in different lengths of time, so the daily burn
 * rate is the only common unit the two sides can meet in.
 */
export function projectedEndBalance(categories = [], settings, incomes = [], period = 'month') {
  if (!settings && !incomes.length) return 0;

  const income = incomes.length > 0
    ? getNormalisedIncomeTotal(incomes, period)
    : (settings?.income || 0);

  const periodDays = getPeriodDays(period);
  const burnRates = getDailyBurnRate(categories, settings, incomes);
  const totalProjected = Object.values(burnRates).reduce((sum, rate) => sum + rate, 0) * periodDays;

  return roundMoney(income - totalProjected);
}

// ── Goals ────────────────────────────────────────────────────────────────────

export function getGoalProgress(goal) {
  const target = Math.abs(roundMoney(goal?.target));
  const saved = Math.max(0, roundMoney(goal?.saved));
  const remaining = Math.max(0, roundMoney(target - saved));

  return {
    target,
    saved,
    remaining,
    pct: target > 0 ? Math.min(100, (saved / target) * 100) : 0,
    complete: target > 0 && saved >= target - 0.005,
  };
}

/**
 * When a goal finishes at its current contribution rate.
 *
 * Returns nulls rather than Infinity when there's no contribution set — "no
 * end date" is the honest answer, and it lets the UI say so.
 */
export function getGoalEta(goal, incomes = [], now = new Date()) {
  const { remaining, complete } = getGoalProgress(goal);
  if (complete) return { cycles: 0, date: null, complete: true };

  const perCycle = roundMoney(goal?.perCycleContribution);
  if (!(perCycle > 0)) return { cycles: null, date: null, complete: false };

  // A debt charging interest can't be divided out like a savings pot: the
  // balance grows between payments. Delegating keeps every existing caller —
  // the Goals view, the off-track nudge — honest without knowing about APR.
  if (goal?.kind === 'debt' && Number(goal?.apr) > 0) {
    const payoff = getDebtPayoff(goal, incomes, now);
    return {
      cycles: payoff.cycles,
      date: payoff.date,
      complete: false,
      perCycle,
      totalInterest: payoff.totalInterest,
      neverClears: payoff.neverClears,
    };
  }

  const income = incomes.find(item => Number(item.id) === Number(goal?.incomeId));
  const cycleDays = getIncomeCycleAverageDays(income ? getIncomeFrequency(income) : 'monthly');
  const cycles = Math.ceil(remaining / perCycle);

  return {
    cycles,
    date: addDays(startOfDay(now), Math.round(cycles * cycleDays)),
    complete: false,
    perCycle,
  };
}

// ── Debt ─────────────────────────────────────────────────────────────────────

// A century of payments. Any debt still running past this is one the payment
// never clears, and the loop needs a floor under it regardless.
const MAX_PAYOFF_CYCLES = 1200;

export const DEBT_AVALANCHE = 'avalanche';
export const DEBT_SNOWBALL = 'snowball';

/**
 * The interest rate for one payment cycle, from an annual APR.
 *
 * Proportional to the cycle length rather than compounded to it, which is how
 * lenders actually quote it — a 24% APR card charges 2% a month, not
 * 1.809% (the rate that would compound to 24% over a year).
 */
export function getDebtPeriodicRate(apr, cycleDays = AVERAGE_MONTH_DAYS) {
  const annual = Number(apr);
  if (!Number.isFinite(annual) || annual <= 0) return 0;
  return (annual / 100) * (cycleDays / 365.25);
}

/**
 * Amortise one debt at its current payment.
 *
 * `getGoalEta` divides what's left by the payment, which is right for a savings
 * pot and wrong for a debt: it ignores the interest still accruing on the
 * balance, so it under-reports both the date and the true cost — the difference
 * between a progress bar and a decision.
 *
 * Returns `neverClears` when the payment doesn't cover the interest. That is
 * the single most important thing this function can tell anyone, so it is a
 * flag rather than an absurdly distant date.
 */
export function getDebtPayoff(goal, incomes = [], now = new Date()) {
  const { remaining, complete } = getGoalProgress(goal);
  const payment = roundMoney(goal?.perCycleContribution);
  const income = incomes.find(item => Number(item.id) === Number(goal?.incomeId));
  const cycleDays = getIncomeCycleAverageDays(income ? getIncomeFrequency(income) : 'monthly');
  const rate = getDebtPeriodicRate(goal?.apr, cycleDays);

  if (complete || remaining <= 0) {
    return { cycles: 0, date: null, totalInterest: 0, totalPaid: 0, neverClears: false, complete: true, rate };
  }
  if (!(payment > 0)) {
    return { cycles: null, date: null, totalInterest: null, totalPaid: null, neverClears: false, complete: false, rate };
  }

  const firstInterest = roundMoney(remaining * rate);
  if (payment <= firstInterest) {
    return {
      cycles: null, date: null, totalInterest: null, totalPaid: null,
      neverClears: true, complete: false, rate,
      interestPerCycle: firstInterest,
    };
  }

  let balance = remaining;
  let totalInterest = 0;
  let totalPaid = 0;
  let cycles = 0;

  while (balance > 0 && cycles < MAX_PAYOFF_CYCLES) {
    const interest = roundMoney(balance * rate);
    // The final payment is only ever what's actually left to clear.
    const due = Math.min(roundMoney(balance + interest), payment);
    totalInterest = roundMoney(totalInterest + interest);
    totalPaid = roundMoney(totalPaid + due);
    balance = roundMoney(balance + interest - due);
    cycles += 1;
  }

  return {
    cycles,
    date: addDays(startOfDay(now), Math.round(cycles * cycleDays)),
    totalInterest,
    totalPaid,
    neverClears: false,
    complete: false,
    rate,
  };
}

/** Debt goals with something still owing, in the order a strategy would clear them. */
export function orderDebts(goals = [], method = DEBT_AVALANCHE, incomes = []) {
  const open = goals
    .filter(goal => goal?.kind === 'debt')
    .map(goal => ({ goal, ...getGoalProgress(goal) }))
    .filter(entry => entry.remaining > 0.005);

  return open.sort((a, b) => {
    if (method === DEBT_SNOWBALL) {
      // Smallest balance first: the point is the momentum of clearing one.
      return a.remaining - b.remaining || Number(b.goal.apr || 0) - Number(a.goal.apr || 0);
    }
    // Avalanche: dearest money first, which is always the cheaper arithmetic.
    const aRate = getDebtPeriodicRate(a.goal.apr, 30);
    const bRate = getDebtPeriodicRate(b.goal.apr, 30);
    return bRate - aRate || a.remaining - b.remaining;
  }).map(entry => entry.goal);
}

/**
 * Run every debt forward together under one payoff order.
 *
 * Each cycle: interest accrues on every balance, the minimum goes to each, and
 * everything left in the pool is thrown at the first debt in the order. As
 * balances clear, their payments cascade to the next — which is the whole
 * mechanism behind both strategies, and the reason the two differ in cost.
 *
 * The pool is what the user already commits (the sum of the per-cycle
 * contributions), so this compares *orderings* of the same money rather than
 * quietly assuming they can pay more.
 */
export function simulateDebtStrategy(goals = [], incomes = [], { method = DEBT_AVALANCHE, now = new Date() } = {}) {
  const ordered = orderDebts(goals, method, incomes);
  if (!ordered.length) return { method, cycles: 0, totalInterest: 0, order: [], cleared: [], neverClears: false };

  const income = incomes.find(item => Number(item.id) === Number(ordered[0]?.incomeId));
  const cycleDays = getIncomeCycleAverageDays(income ? getIncomeFrequency(income) : 'monthly');

  const debts = ordered.map(goal => ({
    id: goal.id,
    name: goal.name,
    balance: getGoalProgress(goal).remaining,
    rate: getDebtPeriodicRate(goal.apr, cycleDays),
    minimum: Math.max(0, roundMoney(goal.minimumPayment)),
    payment: Math.max(0, roundMoney(goal.perCycleContribution)),
    clearedAtCycle: null,
  }));

  const pool = roundMoney(debts.reduce((sum, debt) => sum + debt.payment, 0));
  if (!(pool > 0)) {
    return { method, cycles: null, totalInterest: null, order: debts.map(d => d.name), cleared: [], neverClears: false };
  }

  let totalInterest = 0;
  let cycles = 0;

  while (debts.some(debt => debt.balance > 0.005) && cycles < MAX_PAYOFF_CYCLES) {
    for (const debt of debts) {
      if (debt.balance <= 0) continue;
      const interest = roundMoney(debt.balance * debt.rate);
      totalInterest = roundMoney(totalInterest + interest);
      debt.balance = roundMoney(debt.balance + interest);
    }

    let available = pool;
    // Minimums first, in order, so a debt is never left unserviced because the
    // target debt ate the pool.
    for (const debt of debts) {
      if (debt.balance <= 0 || available <= 0) continue;
      const pay = Math.min(debt.minimum, debt.balance, available);
      debt.balance = roundMoney(debt.balance - pay);
      available = roundMoney(available - pay);
    }
    // Everything left goes at the front of the order, then cascades.
    for (const debt of debts) {
      if (debt.balance <= 0 || available <= 0) continue;
      const pay = Math.min(debt.balance, available);
      debt.balance = roundMoney(debt.balance - pay);
      available = roundMoney(available - pay);
    }

    cycles += 1;
    for (const debt of debts) {
      if (debt.balance <= 0.005 && debt.clearedAtCycle == null) debt.clearedAtCycle = cycles;
    }

    // Nothing moved and nothing is clear: the pool can't outpace the interest.
    if (available >= pool - 0.005 && debts.every(debt => debt.balance > 0.005)) {
      return { method, cycles: null, totalInterest: null, order: debts.map(d => d.name), cleared: [], neverClears: true };
    }
  }

  const neverClears = cycles >= MAX_PAYOFF_CYCLES && debts.some(debt => debt.balance > 0.005);

  return {
    method,
    cycles: neverClears ? null : cycles,
    totalInterest: neverClears ? null : totalInterest,
    date: neverClears ? null : addDays(startOfDay(now), Math.round(cycles * cycleDays)),
    order: debts.map(debt => debt.name),
    cleared: debts.map(debt => ({
      id: debt.id,
      name: debt.name,
      cycles: debt.clearedAtCycle,
      date: debt.clearedAtCycle == null ? null : addDays(startOfDay(now), Math.round(debt.clearedAtCycle * cycleDays)),
    })),
    neverClears,
  };
}

/**
 * Avalanche against snowball, on the same money.
 *
 * Avalanche is always at least as cheap — it is what minimising interest means
 * — so `saving` is what the cheaper order is worth, and the UI can be honest
 * that snowball costs more while still being the one some people finish.
 */
export function compareDebtStrategies(goals = [], incomes = [], now = new Date()) {
  const avalanche = simulateDebtStrategy(goals, incomes, { method: DEBT_AVALANCHE, now });
  const snowball = simulateDebtStrategy(goals, incomes, { method: DEBT_SNOWBALL, now });

  const comparable = avalanche.totalInterest != null && snowball.totalInterest != null;
  return {
    avalanche,
    snowball,
    saving: comparable ? roundMoney(snowball.totalInterest - avalanche.totalInterest) : null,
    // Only worth showing a choice when the two orders actually differ.
    differs: comparable && avalanche.order.join('|') !== snowball.order.join('|'),
  };
}

/** True when a goal will miss its target date at the current rate. */
export function isGoalOffTrack(goal, incomes = [], now = new Date()) {
  if (!goal?.targetDate) return false;
  const target = toValidDate(goal.targetDate);
  if (!target) return false;

  const { complete } = getGoalProgress(goal);
  if (complete) return false;

  const eta = getGoalEta(goal, incomes, now);
  // No date covers both "nothing being contributed" and "the payment never
  // outpaces the interest" — a deadline is missed either way.
  if (!eta.date) return true;
  return eta.date > startOfDay(target);
}

/**
 * Savings still to be set aside this cycle, for deduction from safe-to-spend.
 *
 * Only counts goals that haven't yet had this cycle's contribution taken —
 * money already moved into a goal has left the spendable pool once, and
 * charging for it twice would understate what's actually free.
 *
 * "Already taken" is answered against the income's own `lastPaid`, not against
 * a reconstructed cycle. Both reset paths stamp `lastAutoContributeAt` with the
 * very timestamp they write to `lastPaid` — the scheduled one in
 * `runDueIncomeResets`, the early one in `handleIncomeFastForward` — so the two
 * are directly comparable, and `lastAutoContributeAt` is written by nothing
 * else (a manual `contributeToGoal` touches only `lastContributedAt`).
 *
 * This used to derive the cycle start by handing `getCategoryCycle` a synthetic
 * category, which has no `lastReset` and so fell through to its guess of "the
 * end, minus an average cycle". For an income paid on the 25th that guess lands
 * on the 26th of a 31-day month — one day *after* the real cycle start, and
 * therefore after the contribution stamped on the pay day itself. The goal read
 * as still pending and safe-to-spend was quietly short by a whole cycle's
 * savings, every month that ran 31 days.
 */
export function getGoalCommitment(goals = [], incomes = []) {
  let total = 0;

  for (const goal of goals) {
    const perCycle = roundMoney(goal?.perCycleContribution);
    if (!(perCycle > 0)) continue;

    const { remaining, complete } = getGoalProgress(goal);
    if (complete) continue;

    const income = incomes.find(item => Number(item.id) === Number(goal.incomeId));
    const paidAt = toValidDate(income?.lastPaid);
    const lastTaken = toValidDate(goal.lastAutoContributeAt);
    if (paidAt && lastTaken && lastTaken >= paidAt) continue;

    total = roundMoney(total + Math.min(perCycle, remaining));
  }

  return total;
}

// ── Cash-flow forecast ───────────────────────────────────────────────────────

/**
 * Day-by-day projected account balance.
 *
 * Budget categories answer "can I afford this out of my Groceries allowance?".
 * This answers the different and more urgent question: "will the money actually
 * be in the account when that direct debit comes out?" — the one that produces
 * failed payments.
 *
 * Combines scheduled income, scheduled subscriptions, and the current burn rate
 * for everything else. Returns the series plus the first date the balance goes
 * negative, if any.
 */
export function buildCashFlowForecast({
  account = null,
  categories = [],
  incomes = [],
  subscriptions = [],
  settings = null,
  days = 45,
  now = new Date(),
} = {}) {
  const today = startOfDay(now);
  const end = addDays(today, days);

  // Discretionary burn, excluding anything a subscription already accounts for
  // — those land on their own dates below and would otherwise be counted twice.
  const burnRates = getDailyBurnRate(categories, settings, incomes, now);
  const subscriptionDailyCost = subscriptions
    .filter(sub => sub.active !== false)
    .reduce((sum, sub) => {
      const interval = Math.max(1, Number(sub.interval) || 1);
      const unitDays = { day: 1, week: 7, month: AVERAGE_MONTH_DAYS, year: 365.25 }[sub.intervalUnit || 'month'] ?? AVERAGE_MONTH_DAYS;
      return sum + (Number(sub.amount) || 0) / (interval * unitDays);
    }, 0);
  const dailyBurn = Math.max(0, Object.values(burnRates).reduce((sum, rate) => sum + rate, 0) - subscriptionDailyCost);

  const events = new Map(); // yyyy-MM-dd → [{ label, amount }]
  const addEvent = (date, label, amount) => {
    const day = startOfDay(date);
    if (day < today || day > end) return;
    const key = format(day, 'yyyy-MM-dd');
    if (!events.has(key)) events.set(key, []);
    events.get(key).push({ label, amount: roundMoney(amount) });
  };

  for (const income of incomes) {
    if (income.holdActive) continue;
    const freq = income.resetFrequency || (income.payDayOfMonth ? 'monthly' : null);
    if (!freq) continue;

    let next = calcNextReset(freq, income.payDayOfMonth, toValidDate(income.lastPaid) || today);
    let guard = 0;
    while (next <= end && guard < 240) {
      if (next > today) addEvent(next, income.name || 'Income', Number(income.amount) || 0);
      next = calcNextReset(freq, income.payDayOfMonth, next);
      guard += 1;
    }
  }

  for (const sub of subscriptions) {
    if (sub.active === false || !sub.nextDueAt) continue;
    let next = toValidDate(sub.nextDueAt);
    if (!next) continue;
    next = startOfDay(next);

    let guard = 0;
    while (next <= end && guard < 240) {
      addEvent(next, sub.name || 'Subscription', -(Number(sub.amount) || 0));
      next = addRecurringInterval(next, sub.intervalUnit || 'month', sub.interval || 1);
      guard += 1;
    }
  }

  const series = [];
  let balance = roundMoney(Number(account?.balance) || 0);
  let lowest = { date: null, balance };
  let firstNegative = null;

  for (let day = today; day <= end; day = addDays(day, 1)) {
    const key = format(day, 'yyyy-MM-dd');
    const dayEvents = events.get(key) || [];

    if (day > today) {
      for (const event of dayEvents) balance = roundMoney(balance + event.amount);
      balance = roundMoney(balance - dailyBurn);
    }

    if (balance < lowest.balance) lowest = { date: day, balance };
    if (firstNegative === null && balance < 0) firstNegative = day;

    series.push({
      date: key,
      label: format(day, 'd MMM'),
      balance,
      events: dayEvents,
    });
  }

  return { series, firstNegative, lowest, dailyBurn: roundMoney(dailyBurn) };
}

// ── Nudges ───────────────────────────────────────────────────────────────────

export const NUDGE_DANGER = 'danger';
export const NUDGE_WARN = 'warn';
export const NUDGE_INFO = 'info';

const SUBSCRIPTION_DUE_WINDOW_DAYS = 3;
const BACKUP_STALE_DAYS = 30;
const SUBSCRIPTION_REVIEW_MONTHS = 6;

/**
 * Everything the app wants to tell you, as plain data.
 *
 * One source for both the in-app nudge centre and OS notifications, so the two
 * can never disagree about what's outstanding. Pure and synchronous: no
 * permissions, no scheduling, no side effects — callers decide how to deliver.
 *
 * Each nudge's `id` embeds the period it belongs to, so dismissing "payday
 * today" hides it for today and not forever.
 */
export function buildNudges({
  categories = [],
  incomes = [],
  subscriptions = [],
  goals = [],
  transactions = [],
  settings = null,
  storageState = null,
  now = new Date(),
} = {}) {
  const today = startOfDay(now);
  const nudges = [];
  const dayKey = format(today, 'yyyy-MM-dd');

  // ── Subscriptions due or overdue ──
  for (const sub of subscriptions) {
    if (sub.active === false || !sub.nextDueAt) continue;
    const due = toValidDate(sub.nextDueAt);
    if (!due) continue;

    const days = differenceInDays(startOfDay(due), today);
    if (days > SUBSCRIPTION_DUE_WINDOW_DAYS) continue;

    nudges.push({
      id: `sub-due-${sub.id}-${format(startOfDay(due), 'yyyy-MM-dd')}`,
      severity: days < 0 ? NUDGE_WARN : NUDGE_INFO,
      title: days < 0 ? `${sub.name} is overdue`
        : days === 0 ? `${sub.name} is due today`
        : `${sub.name} due in ${days} day${days === 1 ? '' : 's'}`,
      body: `${fmt(sub.amount || 0)} will be logged automatically.`,
      view: 'subscriptions',
    });
  }

  // ── Payday ──
  for (const income of incomes) {
    if (income.holdActive) continue;
    const freq = income.resetFrequency || (income.payDayOfMonth ? 'monthly' : null);
    if (!freq) continue;

    const base = toValidDate(income.lastPaid) || today;
    let next = calcNextReset(freq, income.payDayOfMonth, base);
    let guard = 0;
    while (next <= today && guard < 240) {
      next = calcNextReset(freq, income.payDayOfMonth, next);
      guard += 1;
    }

    const days = differenceInDays(startOfDay(next), today);
    if (days > 1) continue;

    nudges.push({
      id: `payday-${income.id}-${format(startOfDay(next), 'yyyy-MM-dd')}`,
      severity: NUDGE_INFO,
      title: days === 0 ? `${income.name} lands today` : `${income.name} lands tomorrow`,
      body: `${fmt(income.amount || 0)} — buckets filled from it will refill.`,
      view: 'dashboard',
    });
  }

  // ── Over budget ──
  const overspent = categories.filter(cat => (cat.spent || 0) > getEffectiveAllowance(cat) + 0.005);
  if (overspent.length > 0) {
    const total = roundMoney(overspent.reduce(
      (sum, cat) => sum + ((cat.spent || 0) - getEffectiveAllowance(cat)), 0));
    nudges.push({
      id: `overspent-${dayKey}`,
      severity: NUDGE_DANGER,
      title: `${overspent.length} bucket${overspent.length === 1 ? ' is' : 's are'} behind`,
      body: `${fmt(total)} behind in total: ${overspent.map(c => c.name).join(', ')}. The debt carries into the next period.`,
      view: 'dashboard',
    });
  }

  // ── Broken funding ──
  const incomeIds = new Set(incomes.map(income => Number(income.id)));
  const brokenFunding = categories.filter(cat => {
    if (!incomes.length) return false;
    const allocations = normalizeIncomeAllocations(cat.incomeAllocations);
    return Math.abs(getAllocationPercentTotal(allocations) - 100) > 0.01
      || allocations.some(allocation => !incomeIds.has(allocation.incomeId));
  });
  if (brokenFunding.length > 0) {
    nudges.push({
      id: `funding-${dayKey}`,
      severity: NUDGE_WARN,
      title: `${brokenFunding.length} bucket${brokenFunding.length === 1 ? ' is' : 's are'} not fully funded`,
      body: `${brokenFunding.map(c => c.name).join(', ')} won't reset properly until fixed.`,
      view: 'dashboard',
    });
  }

  // ── Unallocated income ──
  const unallocated = getUnallocatedIncomeTotal(incomes, categories);
  const incomeTotal = incomes.reduce((sum, income) => sum + (Number(income.amount) || 0), 0);
  if (incomeTotal > 0 && unallocated > incomeTotal * 0.2) {
    nudges.push({
      id: `unallocated-${dayKey}`,
      severity: NUDGE_INFO,
      title: `${fmt(unallocated)} of income isn't in a bucket`,
      body: 'Money without a job tends to get spent. Give it a bucket or a goal.',
      view: 'dashboard',
    });
  }

  // ── Goals off track ──
  for (const goal of goals) {
    if (!isGoalOffTrack(goal, incomes, now)) continue;
    const { remaining } = getGoalProgress(goal);
    nudges.push({
      id: `goal-${goal.id}-${format(today, 'yyyy-MM')}`,
      severity: NUDGE_WARN,
      title: `"${goal.name}" won't hit its date`,
      body: `${fmt(remaining)} still to go at the current rate.`,
      view: 'goals',
    });
  }

  // ── Subscription price changes ──
  for (const sub of subscriptions) {
    if (sub.active === false) continue;
    const charges = transactions
      .filter(tx => Number(tx.subscriptionId) === Number(sub.id))
      .sort((a, b) => new Date(b.date) - new Date(a.date));
    if (charges.length < 2) continue;

    const latest = Math.abs(Number(charges[0].amount) || 0);
    const previous = Math.abs(Number(charges[1].amount) || 0);
    if (previous <= 0 || Math.abs(latest - previous) < 0.01) continue;

    nudges.push({
      id: `sub-price-${sub.id}-${latest}`,
      severity: NUDGE_WARN,
      title: `${sub.name} changed price`,
      body: `${fmt(previous)} → ${fmt(latest)} per charge.`,
      view: 'subscriptions',
    });
  }

  // ── Long-running subscriptions worth a look ──
  for (const sub of subscriptions) {
    if (sub.active === false) continue;
    const charges = transactions.filter(tx => Number(tx.subscriptionId) === Number(sub.id));
    if (charges.length < SUBSCRIPTION_REVIEW_MONTHS) continue;

    const total = roundMoney(charges.reduce((sum, tx) => sum + getSignedAmount(tx), 0));
    nudges.push({
      id: `sub-review-${sub.id}-${format(today, 'yyyy-MM')}`,
      severity: NUDGE_INFO,
      title: `You've paid ${fmt(total)} for ${sub.name}`,
      body: `${charges.length} charges so far. Still worth it?`,
      view: 'subscriptions',
    });
  }

  // ── Categories with two things deciding their allowance ──
  //
  // The category editor cannot produce this, but a config import could, and
  // the rows it wrote are still out there. Pacing decides the allowance and the
  // formula is ignored, which silently changes the number the budget was
  // designed around — so say which categories, rather than leaving the user to
  // notice their totals no longer add up.
  const contested = categories.filter(cat => cat.allowanceFormula && getPacedAllowanceConfig(cat));
  if (contested.length) {
    const names = contested.map(cat => cat.name).join(', ');
    nudges.push({
      id: `allowance-source-${contested.map(c => c.id).sort().join('-')}`,
      severity: NUDGE_WARN,
      title: contested.length === 1
        ? `${contested[0].name} has two fills`
        : `${contested.length} buckets have two fills`,
      body: `${names} ${contested.length === 1 ? 'sets' : 'set'} a spending pace and a formula. `
        + 'The pace is deciding the allowance and the formula is ignored — open the bucket and '
        + 'pick one.',
      view: 'dashboard',
    });
  }

  // ── Backup health ──
  // ── Budget config ──
  // A staged config changes every allowance on a date the user chose days or
  // weeks ago. Saying so up front is the difference between "my budget landed"
  // and "something rewrote my budget overnight".
  const staged = settings?.stagedBudgetConfig;
  if (staged && !staged.consumedAt) {
    if (staged.lastAttemptErrors?.length) {
      nudges.push({
        id: `budget-config-failed-${staged.stagedAt}-${staged.lastAttemptAt || ''}`,
        severity: NUDGE_DANGER,
        title: 'Your new budget could not be applied',
        body: `${staged.lastAttemptErrors[0].message} Nothing was changed — your previous budget is still running.`,
        view: 'settings',
      });
    } else {
      const count = staged.plan?.categories?.length || 0;
      nudges.push({
        id: `budget-config-staged-${staged.stagedAt}`,
        severity: NUDGE_INFO,
        title: 'A new budget is waiting for payday',
        body: `${count} bucket${count === 1 ? '' : 's'} will be redefined at your next reset. Nothing has changed yet.`,
        view: 'settings',
      });
    }
  }

  const appliedUndo = settings?.budgetConfigUndo;
  if (appliedUndo?.appliedAt) {
    const appliedOn = toValidDate(appliedUndo.appliedAt);
    if (appliedOn) {
      nudges.push({
        id: `budget-config-applied-${appliedUndo.appliedAt}`,
        severity: NUDGE_INFO,
        title: 'Your new budget is live',
        body: `Applied on ${format(startOfDay(appliedOn), 'd MMM')}. It can be undone from Settings until your next reset.`,
        view: 'settings',
      });
    }
  }

  // Everything lives in one browser. Clearing site data loses the lot, and
  // there is no server-side copy to fall back on.
  const lastBackup = toValidDate(settings?.lastBackupAt);
  const hasData = transactions.length > 0 || categories.length > 0;
  if (hasData) {
    const daysSince = lastBackup ? differenceInDays(today, startOfDay(lastBackup)) : null;
    if (daysSince == null || daysSince >= BACKUP_STALE_DAYS) {
      nudges.push({
        id: `backup-${format(today, 'yyyy-MM')}`,
        severity: NUDGE_WARN,
        title: lastBackup ? `No backup for ${daysSince} days` : 'You have never backed up',
        body: 'Your data lives only in this browser. Clearing site data would lose it.',
        view: 'settings',
      });
    }
  }

  // ── Evictable storage ──
  // Stronger than the backup nudge and deliberately separate: a stale backup
  // means an out-of-date copy exists, whereas evictable storage means the
  // browser is free to delete the original without asking. `null` is "not
  // checked yet", which must stay silent rather than alarm on a race.
  if (hasData && storageState === 'best-effort') {
    nudges.push({
      id: `storage-evictable-${format(today, 'yyyy-MM')}`,
      severity: NUDGE_WARN,
      title: 'Your data can be evicted',
      body: 'This browser has not promised to keep it. Turn on persistent storage in Settings.',
      view: 'settings',
    });
  }

  const order = { [NUDGE_DANGER]: 0, [NUDGE_WARN]: 1, [NUDGE_INFO]: 2 };
  return nudges.sort((a, b) => order[a.severity] - order[b.severity]);
}

/** Drop nudges the user has already dismissed. */
export function filterDismissedNudges(nudges = [], dismissed = {}) {
  return nudges.filter(nudge => !dismissed?.[nudge.id]);
}

// ── Insight ──────────────────────────────────────────────────────────────────

/**
 * Where the money actually went, by merchant.
 *
 * Categories say what kind of spending it was; merchants say what you actually
 * bought — which is usually the more actionable of the two.
 */
export function getMerchantBreakdown(transactions = [], { since = null, limit = 8 } = {}) {
  const from = toValidDate(since);
  const totals = new Map();

  for (const tx of transactions) {
    const date = toValidDate(tx.date);
    if (from && (!date || date < from)) continue;

    const label = getTransactionMerchant(tx) || 'Uncategorised';
    const key = label.toLowerCase();
    const existing = totals.get(key) || { label, total: 0, count: 0 };
    existing.total = roundMoney(existing.total + getSignedAmount(tx));
    existing.count += 1;
    totals.set(key, existing);
  }

  return [...totals.values()]
    .filter(entry => entry.total > 0)
    .sort((a, b) => b.total - a.total)
    .slice(0, limit);
}

/**
 * A long look back — the retrospective the app never had.
 *
 * `getCycleComparison` covers this cycle against the last, and
 * `buildMonthlyHistory` charts six months of category totals. Neither answers
 * the questions you ask once a year: where did it all actually go, which months
 * were the bad ones, and has the subscription pile quietly grown?
 *
 * Everything is derived from the transaction log, which is the real record —
 * the spend counters are per-cycle and reset, so they cannot answer any of this.
 *
 * Refunds subtract via `getSignedAmount`, so a category with a big return shows
 * what it truly cost rather than what passed through it.
 */
export function buildReview({
  transactions = [], categories = [], incomeEvents = [], subscriptions = [],
  months = 12, now = new Date(),
} = {}) {
  const to = startOfDay(now);
  const from = startOfDay(subMonths(to, months - 1));
  const fromMonthKey = format(from, 'yyyy-MM');
  const catMap = new Map(categories.map(category => [Number(category.id), category]));
  const subscriptionIds = new Set(subscriptions.map(sub => Number(sub.id)));

  // One bucket per month in the window, created up front so a month with no
  // spending charts as a genuine zero rather than vanishing from the series.
  const monthly = new Map();
  for (let i = 0; i < months; i += 1) {
    const date = subMonths(to, months - 1 - i);
    monthly.set(format(date, 'yyyy-MM'), {
      key: format(date, 'yyyy-MM'),
      label: format(date, 'MMM yy'),
      spent: 0, income: 0, subscriptions: 0, count: 0,
    });
  }

  const byCategory = new Map();
  let spent = 0;
  let refunded = 0;
  let transactionCount = 0;
  let biggest = null;

  for (const tx of transactions) {
    const date = toValidDate(tx.date);
    if (!date) continue;
    const key = format(date, 'yyyy-MM');
    if (key < fromMonthKey) continue;

    const bucket = monthly.get(key);
    if (!bucket) continue;

    const signed = getSignedAmount(tx);
    const amount = Math.abs(Number(tx.amount) || 0);

    bucket.spent = roundMoney(bucket.spent + signed);
    bucket.count += 1;
    if (subscriptionIds.has(Number(tx.subscriptionId))) {
      bucket.subscriptions = roundMoney(bucket.subscriptions + signed);
    }

    if (isRefund(tx)) refunded = roundMoney(refunded + amount);
    else spent = roundMoney(spent + amount);
    transactionCount += 1;

    const categoryId = Number(tx.categoryId);
    const entry = byCategory.get(categoryId) || { id: categoryId, total: 0, count: 0 };
    entry.total = roundMoney(entry.total + signed);
    entry.count += 1;
    byCategory.set(categoryId, entry);

    // Biggest single outgoing, refunds excluded — a large refund is good news.
    if (!isRefund(tx) && (!biggest || amount > Math.abs(Number(biggest.amount) || 0))) biggest = tx;
  }

  let income = 0;
  for (const event of incomeEvents) {
    const date = toValidDate(event.date);
    if (!date) continue;
    const key = format(date, 'yyyy-MM');
    const bucket = monthly.get(key);
    if (!bucket) continue;
    const amount = Number(event.amount) || 0;
    bucket.income = roundMoney(bucket.income + amount);
    income = roundMoney(income + amount);
  }

  const series = [...monthly.values()].map(row => ({ ...row, net: roundMoney(row.income - row.spent) }));
  const net = roundMoney(spent - refunded);

  const categoryRows = [...byCategory.values()]
    .map(entry => {
      const category = catMap.get(entry.id);
      return {
        id: entry.id,
        name: category?.name || 'Deleted category',
        color: category?.color || 'var(--accent-blue)',
        total: entry.total,
        count: entry.count,
        share: net > 0 ? roundMoney((entry.total / net) * 100) : 0,
        monthlyAverage: roundMoney(entry.total / months),
      };
    })
    .filter(row => row.total > 0)
    .sort((a, b) => b.total - a.total);

  // Only months that actually happened can be the busiest or the quietest — a
  // window longer than the history would otherwise crown an empty month.
  const active = series.filter(row => row.count > 0);
  const bySpend = [...active].sort((a, b) => b.spent - a.spent);

  // Subscription creep: the first and last months that had any, so a window
  // starting before the first subscription doesn't report infinite growth.
  const withSubs = series.filter(row => row.subscriptions > 0);
  const firstSubs = withSubs[0]?.subscriptions ?? 0;
  const lastSubs = withSubs.at(-1)?.subscriptions ?? 0;

  return {
    from,
    to,
    months,
    totals: {
      spent, refunded, net, income,
      saved: roundMoney(income - net),
      transactionCount,
      monthlyAverage: roundMoney(net / months),
    },
    series,
    categories: categoryRows,
    merchants: getMerchantBreakdown(transactions, { since: from, limit: 8 }),
    subscriptionTrend: withSubs.length > 1
      ? {
        first: firstSubs,
        last: lastSubs,
        firstLabel: withSubs[0].label,
        lastLabel: withSubs.at(-1).label,
        change: roundMoney(lastSubs - firstSubs),
        changePct: firstSubs > 0 ? roundMoney(((lastSubs - firstSubs) / firstSubs) * 100) : null,
        total: roundMoney(series.reduce((sum, row) => sum + row.subscriptions, 0)),
      }
      : null,
    biggest,
    busiest: bySpend[0] || null,
    quietest: bySpend.length > 1 ? bySpend.at(-1) : null,
    hasData: transactionCount > 0,
  };
}

/**
 * This cycle versus the one before it, overall and per category.
 *
 * Cycles are resolved per category, so a weekly-funded category is compared
 * against its own previous week rather than against a calendar month.
 */
export function getCycleComparison(transactions = [], categories = [], incomes = [], settings = null, now = new Date()) {
  const rows = [];
  let currentTotal = 0;
  let previousTotal = 0;

  for (const category of categories) {
    const cycle = getCategoryCycle(category, incomes, settings, now);
    const previousStart = addDays(cycle.start, -cycle.days);

    let current = 0;
    let previous = 0;

    for (const tx of transactions) {
      if (Number(tx.categoryId) !== Number(category.id)) continue;
      const date = toValidDate(tx.date);
      if (!date) continue;
      const day = startOfDay(date);

      if (day >= cycle.start && day < cycle.end) current = roundMoney(current + getSignedAmount(tx));
      else if (day >= previousStart && day < cycle.start) previous = roundMoney(previous + getSignedAmount(tx));
    }

    currentTotal = roundMoney(currentTotal + current);
    previousTotal = roundMoney(previousTotal + previous);

    rows.push({
      id: category.id,
      name: category.name,
      color: category.color,
      current,
      previous,
      change: roundMoney(current - previous),
      // No previous spend means "new", not "infinitely worse" — leave the
      // percentage null so callers can say so rather than print ∞%.
      changePct: previous > 0 ? roundMoney(((current - previous) / previous) * 100) : null,
    });
  }

  return {
    categories: rows.sort((a, b) => Math.abs(b.change) - Math.abs(a.change)),
    currentTotal,
    previousTotal,
    change: roundMoney(currentTotal - previousTotal),
    changePct: previousTotal > 0 ? roundMoney(((currentTotal - previousTotal) / previousTotal) * 100) : null,
  };
}

/**
 * Running account balance over time, derived from the ledger.
 *
 * Balances aren't stored historically — only the current figure is. Working
 * backwards from it keeps the series consistent with what the app shows now,
 * rather than inventing a second source of truth.
 */
export function buildBalanceHistory(account, { transactions = [], incomeEvents = [], transfers = [], days = 60 } = {}) {
  const today = startOfDay(new Date());
  const from = addDays(today, -days);
  const accountId = Number(account?.id);

  const deltas = new Map(); // yyyy-MM-dd → net change that day
  const bump = (date, amount) => {
    const day = toValidDate(date);
    if (!day) return;
    const key = format(startOfDay(day), 'yyyy-MM-dd');
    deltas.set(key, roundMoney((deltas.get(key) || 0) + amount));
  };

  for (const tx of transactions) {
    if (Number(tx.accountId) !== accountId) continue;
    bump(tx.date, -getSignedAmount(tx));
  }
  for (const event of incomeEvents) {
    if (Number(event.accountId) !== accountId) continue;
    bump(event.date, Number(event.amount) || 0);
  }
  for (const transfer of transfers) {
    const amount = Number(transfer.amount) || 0;
    if (Number(transfer.toAccountId) === accountId) bump(transfer.date, amount);
    if (Number(transfer.fromAccountId) === accountId) bump(transfer.date, -amount);
  }

  // Walk back from today's known balance to find where the window started.
  let balance = roundMoney(Number(account?.balance) || 0);
  const series = [];
  for (let day = today; day >= from; day = addDays(day, -1)) {
    const key = format(day, 'yyyy-MM-dd');
    series.unshift({ date: key, label: format(day, 'd MMM'), balance });
    balance = roundMoney(balance - (deltas.get(key) || 0));
  }

  return series;
}

/**
 * Everything you own, across every account, over time — plus what you owe.
 *
 * The asset side is real history: the same backwards walk from today's known
 * balance that `buildBalanceHistory` does, summed across accounts. Nothing is
 * invented, and the last point always equals the total the Accounts page shows.
 *
 * The debt side deliberately isn't a series. Finesse records what remains on a
 * debt goal, not when each payment landed, so any historical debt line would be
 * fabricated — and drawing today's balance flat across the last six months
 * would claim you owed that much all along. So debt is reported as a single
 * current figure, and `debtHasHistory: false` tells the UI to say so rather
 * than plot a line it can't stand behind.
 *
 * Savings goals are not added as assets: contributing to one is an earmark, not
 * a transfer, so that money is already inside an account balance. Counting it
 * again would inflate net worth by the size of every pot.
 */
export function buildNetWorthHistory({
  accounts = [], transactions = [], incomeEvents = [], transfers = [], goals = [], days = 90,
} = {}) {
  const today = startOfDay(new Date());
  const from = addDays(today, -days);
  const accountIds = new Set(accounts.map(account => Number(account.id)));

  const deltas = new Map();
  const bump = (date, amount) => {
    const day = toValidDate(date);
    if (!day) return;
    const key = format(startOfDay(day), 'yyyy-MM-dd');
    deltas.set(key, roundMoney((deltas.get(key) || 0) + amount));
  };

  for (const tx of transactions) {
    if (!accountIds.has(Number(tx.accountId))) continue;
    bump(tx.date, -getSignedAmount(tx));
  }
  for (const event of incomeEvents) {
    if (!accountIds.has(Number(event.accountId))) continue;
    bump(event.date, Number(event.amount) || 0);
  }
  // Transfers between two tracked accounts net to nothing across the whole
  // estate, so only one leg landing outside it moves the total.
  for (const transfer of transfers) {
    const amount = Number(transfer.amount) || 0;
    const into = accountIds.has(Number(transfer.toAccountId));
    const outOf = accountIds.has(Number(transfer.fromAccountId));
    if (into && !outOf) bump(transfer.date, amount);
    if (outOf && !into) bump(transfer.date, -amount);
  }

  const debt = roundMoney(goals
    .filter(goal => goal?.kind === 'debt')
    .reduce((sum, goal) => sum + getGoalProgress(goal).remaining, 0));

  let assets = roundMoney(accounts.reduce((sum, account) => sum + (Number(account.balance) || 0), 0));
  const latestAssets = assets;
  const series = [];

  for (let day = today; day >= from; day = addDays(day, -1)) {
    const key = format(day, 'yyyy-MM-dd');
    series.unshift({ date: key, label: format(day, 'd MMM'), assets });
    assets = roundMoney(assets - (deltas.get(key) || 0));
  }

  return {
    series,
    debtHasHistory: false,
    current: {
      assets: latestAssets,
      debt,
      netWorth: roundMoney(latestAssets - debt),
    },
    // How the estate moved over the window — the figure a trend is actually for.
    change: series.length ? roundMoney(latestAssets - series[0].assets) : 0,
  };
}

/**
 * Transactions that stand out against their category's usual size.
 *
 * Uses a median-based threshold rather than a mean: a single huge outlier drags
 * a mean upward enough to hide itself.
 */
export function flagUnusualSpend(transactions = [], { multiplier = 3, minimumAmount = 20 } = {}) {
  const byCategory = new Map();
  for (const tx of transactions) {
    if (isRefund(tx)) continue;
    const key = Number(tx.categoryId);
    if (!byCategory.has(key)) byCategory.set(key, []);
    byCategory.get(key).push(Math.abs(Number(tx.amount) || 0));
  }

  const thresholds = new Map();
  for (const [categoryId, amounts] of byCategory) {
    if (amounts.length < 4) continue; // too little history to call anything unusual
    const sorted = [...amounts].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    if (median > 0) thresholds.set(categoryId, median * multiplier);
  }

  const flagged = new Set();
  for (const tx of transactions) {
    if (isRefund(tx)) continue;
    const threshold = thresholds.get(Number(tx.categoryId));
    const amount = Math.abs(Number(tx.amount) || 0);
    if (threshold && amount >= Math.max(threshold, minimumAmount)) flagged.add(tx.id);
  }

  return flagged;
}

export function fmt(amount) {
  return new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(amount);
}

/**
 * Convert a `yyyy-MM-dd` date-only string to an ISO timestamp anchored at
 * local midnight. Using `new Date('yyyy-MM-dd')` parses as UTC, which can shift
 * the stored day backwards in negative-offset timezones; this keeps the saved
 * day identical to the day the user picked.
 */
export function dateOnlyToISO(value) {
  if (!value) return new Date().toISOString();
  const parsed = new Date(`${value}T00:00:00`);
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

function getCycleStartForDate(date, payDay) {
  const year = date.getFullYear();
  const month = date.getMonth();
  const day = date.getDate();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const effectiveDay = Math.min(payDay, daysInMonth);
  if (day >= effectiveDay) {
    return new Date(year, month, effectiveDay);
  }
  const prevYear = month === 0 ? year - 1 : year;
  const prevMonth = month === 0 ? 11 : month - 1;
  const daysInPrevMonth = new Date(prevYear, prevMonth + 1, 0).getDate();
  return new Date(prevYear, prevMonth, Math.min(payDay, daysInPrevMonth));
}

/**
 * Running total of over/underspend against `allowance`, summed across every
 * past budget cycle.
 *
 * `options` may be a plain pay-day number (legacy monthly behaviour) or
 * `{ freq, payDayOfMonth, anchor, resetAt }`. Weekly/fortnightly/4-weekly
 * cycles are bucketed by offset from `anchor` — slicing them by day-of-month,
 * as this previously did, put several cycles' spend into a single bucket and
 * reported phantom overspend.
 *
 * `resetAt`, when set, excludes every transaction dated before it — this is
 * the user zeroing the all-time counter from `CategoryDetail`, not a change
 * to the transaction log itself.
 */
export function getCumulativeOverspend(categoryId, allowance, transactions, options = 1) {
  if (!allowance || allowance <= 0) return 0;

  const config = (options && typeof options === 'object') ? options : { payDayOfMonth: options };
  const resetAt = toValidDate(config.resetAt);

  const catTxs = transactions.filter(tx => Number(tx.categoryId) === Number(categoryId)
    && (!resetAt || (toValidDate(tx.date) && toValidDate(tx.date) >= resetAt)));
  if (!catTxs.length) return 0;

  const freq = config.freq || 'monthly';
  const payDay = Number(config.payDayOfMonth) || 1;
  const anchor = toValidDate(config.anchor);
  const fixedCycleDays = { weekly: 7, fortnightly: 14, '4weekly': 28 }[freq] || null;

  const cycleSpend = new Map();
  for (const tx of catTxs) {
    const date = toValidDate(tx.date);
    if (!date) continue;

    let key;
    if (fixedCycleDays && anchor) {
      key = `c${Math.floor(differenceInDays(startOfDay(date), startOfDay(anchor)) / fixedCycleDays)}`;
    } else {
      const cycleStart = getCycleStartForDate(date, payDay);
      key = `${cycleStart.getFullYear()}-${cycleStart.getMonth()}-${cycleStart.getDate()}`;
    }
    cycleSpend.set(key, roundMoney((cycleSpend.get(key) || 0) + getSignedAmount(tx)));
  }

  let cumulative = 0;
  for (const spent of cycleSpend.values()) {
    cumulative += spent - allowance;
  }
  return roundMoney(cumulative);
}

/**
 * Compress a JSON-serialisable snapshot into a URL-safe string for embedding
 * in a share link's hash fragment.
 */
export function encodeSnapshotForUrl(snapshot) {
  return compressToEncodedURIComponent(JSON.stringify(snapshot));
}

/**
 * Reverse of encodeSnapshotForUrl. Returns null on any decode/parse failure
 * so callers can safely no-op on a missing or corrupt fragment.
 */
export function decodeSnapshotFromUrl(encoded) {
  if (!encoded) return null;
  try {
    const json = decompressFromEncodedURIComponent(encoded);
    if (!json) return null;
    return JSON.parse(json);
  } catch {
    return null;
  }
}

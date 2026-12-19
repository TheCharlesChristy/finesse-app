/**
 * End-to-end smoke test against a running Finesse build.
 *
 * Drives a real browser through the core flow — onboarding, adding an income,
 * a category and an expense, then every view — and fails on any console error
 * or unrendered view. Unit tests can't catch a broken lazy import, a bad modal
 * barrel export or a crashing view; this can.
 *
 *   npm run build && npm run preview   # in one shell
 *   npm run smoke                      # in another
 *
 * Set SMOKE_URL to point at a different origin (defaults to the preview server).
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';

const BASE = process.env.SMOKE_URL || 'http://localhost:4173/finesse-app/';

// The sandboxed browser install isn't always where Playwright expects it.
function findChromium() {
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers';
  if (!existsSync(root)) return undefined;
  const dir = readdirSync(root).find(name => /^chromium-\d+$/.test(name));
  if (!dir) return undefined;
  return ['chrome-linux64', 'chrome-linux']
    .map(folder => join(root, dir, folder, 'chrome'))
    .find(bin => existsSync(bin));
}

/**
 * A statement PDF with a real text layer, laid out in columns the way a UK
 * bank prints one: Date | Payment type | Details | Paid out | Paid in |
 * Balance, with the amount unsigned in whichever money column applies.
 *
 * Built by hand rather than with a PDF library so this stays dependency-free.
 * It only needs to be a valid PDF with positioned text in Helvetica — a
 * standard font pdf.js already has metrics for, which is what lets it report
 * the run widths the column reader slices on.
 *
 * This is the one path unit tests genuinely cannot reach: the lazy
 * `import('../../ocr')`, pdf.js and its worker actually loading from the built
 * bundle, and the column reader running against a document rather than a
 * fixture. It has broken in production more than once.
 */
function statementPdf(rows) {
  const COLUMNS = [40, 100, 170, 360, 430, 500];
  const show = (cells, y) => cells
    .map((cell, i) => (cell ? `BT /F1 9 Tf 1 0 0 1 ${COLUMNS[i]} ${y} Tm (${cell}) Tj ET\n` : ''))
    .join('');

  let content = show(['Your statement 1 August 2026 to 31 August 2026'], 800);
  content += show(['Date', 'Payment type', 'Details', 'Paid out', 'Paid in', 'Balance'], 740);
  let y = 720;
  for (const row of rows) { content += show(row, y); y -= 16; }
  content += show(['', '', 'BALANCE CARRIED FORWARD', '', '', '974.74'], y - 10);

  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] '
      + '/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });

  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

const errors = [];
const step = (msg) => console.log(`  ✓ ${msg}`);

// Six nav entries now, with the pages that used to be their own entries folded
// in as tabs on three of them. `go()` keeps the walkthrough below reading the
// way it did when each was a destination: name the thing you want, land on it.
const PAGE_OF = {
  Transactions: 'Activity',
  Calendar: 'Activity',
  Subscriptions: 'Activity',
  Outlook: 'Insights',
  Budget: 'Insights',
  History: 'Insights',
  'Looking Back': 'Insights',
  Goals: 'Goals',
  Wishlist: 'Goals',
  Income: 'Buckets',
  Accounts: 'Settings',
};

// Long enough to be a passphrase rather than a PIN, which is what puts the
// lock screen on its text-input path.
const SMOKE_PASSPHRASE = 'smoke-test-passphrase';

const browser = await chromium.launch({ executablePath: findChromium() });
const page = await browser.newPage(process.env.SMOKE_MOBILE === '1' ? {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
} : {});

// Make the intermittent storage-failure path controllable from the smoke
// walk. This is installed before the app opens Dexie, so the simulated failure
// exercises the same IndexedDB transaction boundary as a real closed store.
await page.addInitScript(() => {
  window.__failIndexedDbStores = [];
  window.__smokeUnhandledRejections = [];
  window.addEventListener('unhandledrejection', event => {
    window.__smokeUnhandledRejections.push(String(event.reason));
  });

  const original = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (stores, mode, ...rest) {
    const names = Array.isArray(stores) ? stores : [stores];
    if (mode === 'readwrite' && window.__failIndexedDbStores.some(name => names.includes(name))) {
      throw new DOMException('Simulated IndexedDB write failure', 'InvalidStateError');
    }
    return original.call(this, stores, mode, ...rest);
  };
});

page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
page.on('console', m => {
  if (m.type() !== 'error') return;
  // Web fonts are fetched from Google and may be blocked offline; that's an
  // environment limitation, not an application fault.
  if (/fonts\.(googleapis|gstatic)/.test(m.text() + (m.location()?.url || ''))) return;
  errors.push(`console: ${m.text()}`);
});

/**
 * Card titles render as tracked small-caps, so `innerText` hands them back
 * upper-cased — the DOM text is unchanged, but a substring check against the
 * written form would fail on every card on the page. Compare case-insensitively
 * rather than writing "STORAGE" into an assertion and losing the ability to
 * tell a styling change from a missing card.
 */
const shows = (haystack, needle) => haystack.toLowerCase().includes(needle.toLowerCase());

async function go(name) {
  const parent = PAGE_OF[name];
  await navigate(parent || name);
  await page.waitForTimeout(300);
  if (parent) await page.getByRole('tab', { name, exact: true }).click();
  await page.waitForTimeout(350);
}

async function navigate(name) {
  const buttons = page.getByRole('button', { name, exact: true });
  for (let index = 0; index < await buttons.count(); index += 1) {
    const button = buttons.nth(index);
    if (await button.isVisible().catch(() => false)) {
      await button.click();
      return;
    }
  }
  {
    await page.getByRole('button', { name: 'More sections' }).click();
    await page.getByRole('button', { name, exact: true }).last().click();
  }
}

/**
 * Settings is a consolidated page like the rest, so a card there is two clicks
 * away: the nav entry, then the tab that holds it. Everything below that used
 * to reach straight for a card by its text goes through here instead.
 */
async function settingsTab(tab) {
  await navigate('Settings');
  await page.waitForTimeout(300);
  await page.getByRole('tab', { name: tab, exact: true }).click();
  await page.waitForTimeout(400);
}

await page.goto(BASE, { waitUntil: 'networkidle' });

await page.getByText('Welcome to Finesse').waitFor({ timeout: 15000 });
step('first-run wizard renders');

// The wizard creates the income; categories are added by hand afterwards so the
// rest of the walkthrough works against known figures.
await page.getByLabel("What do you call it?").fill('Salary');
await page.getByLabel(/How much/).fill('2000');
await page.getByRole('button', { name: 'Continue' }).click();
await page.getByRole('radio', { name: /I will set my own up/ }).click();
await page.getByRole('button', { name: 'Start budgeting' }).click();
await page.waitForTimeout(700);

const afterWizard = await page.locator('body').innerText();
if (!afterWizard.includes('Salary')) errors.push('wizard did not create the income');
step('wizard creates the income');

await page.getByRole('button', { name: 'Bucket', exact: true }).click();
await page.getByRole('dialog').waitFor();
await page.getByLabel('Name').fill('Groceries');
await page.locator('input[placeholder*="300"]').fill('400');
await page.evaluate(() => { window.__failIndexedDbStores = ['categories']; });
await page.getByRole('button', { name: 'Create bucket', exact: true }).click();
await page.getByRole('dialog').getByText(/Could not save the bucket/).waitFor({ timeout: 5000 });
if (await page.getByLabel('Name').inputValue() !== 'Groceries') errors.push('failed category save discarded the entered name');
const categoryWriteRejections = await page.evaluate(() => window.__smokeUnhandledRejections.length);
if (categoryWriteRejections) errors.push(`failed category save caused ${categoryWriteRejections} unhandled rejection(s)`);
await page.evaluate(() => { window.__failIndexedDbStores = []; });
await page.getByRole('button', { name: 'Create bucket', exact: true }).click();
await page.getByRole('dialog').waitFor({ state: 'detached' });
step('category added and funded');

await page.getByRole('button', { name: 'Expense', exact: true }).click();
await page.getByRole('dialog').waitFor();
await page.getByLabel('Amount (£)').fill('25.50');
await page.getByLabel('Note / merchant').fill('Tesco');
await page.getByRole('button', { name: 'Add Expense', exact: true }).click();
await page.getByRole('dialog').waitFor({ state: 'detached' });
await page.getByRole('heading', { name: 'Recent' }).waitFor({ timeout: 5000 });
step('expense logged');

const body = await page.locator('body').innerText();
for (const expected of ['£374.50', 'Tesco', 'Groceries']) {
  if (!shows(body, expected)) errors.push(`home missing: ${expected}`);
}
await go('Income');
const incomeBody = await page.locator('body').innerText();
for (const expected of ['£2,000.00', '£400.00 filling buckets', '£1,600.00 free']) {
  if (!shows(incomeBody, expected)) errors.push(`income tab missing: ${expected}`);
}
step('home and income reconcile (2000 income − 400 filling buckets, 374.50 left of 400)');

for (const name of ['Buckets', 'Activity', 'Insights', 'Goals', 'Settings', 'Home']) {
  await navigate(name);
  await page.waitForTimeout(350);
  const heading = await page.locator('h1').innerText();
  if (!heading.includes(name)) errors.push(`view "${name}" did not render (h1 was "${heading}")`);
}
step('all 6 views render');

await go('Accounts');
if (!shows(await page.locator('body').innerText(), 'Transfer')) errors.push('accounts tab did not render');
step('accounts live inside Settings');

// And every tab within them — a consolidated page that renders its first tab
// and throws on the third is exactly what this script exists to catch.
for (const [name, marker] of [
  ['Transactions', 'Bulk Add'],
  ['Calendar', 'Financial Calendar'],
  ['Subscriptions', 'Recurring expenses'],
  ['Outlook', 'Predicted Spending'],
  ['Budget', 'Budget Usage'],
  ['History', 'Where Your Money Goes'],
  ['Looking Back', 'What actually happened'],
  ['Goals', 'saving pots and debts'],
  ['Wishlist', 'Add Item'],
]) {
  await go(name);
  const body = await page.locator('body').innerText();
  if (!shows(body, marker)) errors.push(`tab "${name}" did not render (looked for "${marker}")`);
}
step('all 9 tabs render inside their pages');

// Back to where the walkthrough continues from.
await navigate('Home');
await page.waitForTimeout(400);

await navigate('Buckets');
await page.waitForTimeout(300);
await page.getByRole('tab', { name: 'Buckets', exact: true }).click();
await page.getByRole('button', { name: 'Move money' }).click();
await page.getByRole('dialog').waitFor();
const moveText = await page.getByRole('dialog').innerText();
if (!shows(moveText, 'Outside the buckets')) errors.push('move-money modal: no outside source offered');
await page.getByRole('button', { name: 'Cancel' }).click();
await page.getByRole('dialog').waitFor({ state: 'detached' });
step('move-money modal opens from Buckets');

// The bucket editor: a bucket either keeps what is left (with an optional cap)
// or empties each period, and an emptying one can hand its spare money on.
await page.getByRole('button', { name: 'Bucket', exact: true }).click();
await page.getByRole('dialog').waitFor();
const editor = page.getByRole('dialog');
if (!shows(await editor.innerText(), 'debt always carries')) errors.push('bucket editor does not say that debt always carries');
await editor.getByRole('radio', { name: 'Keep what’s left' }).click();
if (!(await editor.getByLabel('Stop at (optional)').count())) errors.push('keep mode offers no cap');
await editor.getByRole('radio', { name: 'Empty it' }).click();
if (await editor.getByLabel('Stop at (optional)').count()) errors.push('empty mode still offers a cap');
if (!(await editor.getByLabel('Spare money goes to').count())) errors.push('empty mode offers no place for spare money to go');
await page.getByRole('button', { name: 'Cancel' }).click();
await page.getByRole('dialog').waitFor({ state: 'detached' });
step('bucket editor switches between keep (with a cap) and empty (with a spare-money target)');

// ── Fast capture ─────────────────────────────────────────────────────────

// Command palette: opens on ⌘K, and running a command does the thing.
await page.keyboard.press('ControlOrMeta+k');
await page.getByRole('dialog', { name: 'Command palette' }).waitFor({ timeout: 5000 });
await page.getByPlaceholder('Jump to a view').fill('forecast');
await page.keyboard.press('Enter');
await page.waitForTimeout(400);
if (!(await page.locator('h1').innerText()).includes('Insights')) {
  errors.push('command palette did not navigate to Forecasting');
}
step('command palette navigates');

// Merchant memory: typing a known merchant should re-suggest its category.
await navigate('Home');
await page.waitForTimeout(300);
await page.keyboard.press('a'); // shortcut
await page.getByRole('dialog').waitFor({ timeout: 5000 });
await page.getByLabel('Amount (£)').fill('12');
await page.getByLabel('Note / merchant').fill('Tesco');
await page.waitForTimeout(250);
const modalText = await page.getByRole('dialog').innerText();
if (!/usually put "Tesco"|Matched your rule/.test(modalText)) {
  errors.push(`no merchant suggestion shown for a repeat merchant:\n${modalText}`);
}
step('“a” shortcut opens capture; merchant memory suggests a category');

// Refund: reduces category spend rather than inflating it.
await page.getByRole('button', { name: 'Refund' }).click();
await page.evaluate(() => { window.__failIndexedDbStores = ['transactions']; });
await page.getByRole('button', { name: 'Add Refund', exact: true }).click();
const failedRefund = page.getByRole('dialog').getByText(/Could not save this transaction/);
await failedRefund.waitFor({ timeout: 5000 });
if (await page.getByRole('dialog').count() !== 1) errors.push('failed refund closed the transaction dialog');
if (await page.getByLabel('Amount (£)').inputValue() !== '12') errors.push('failed refund discarded the entered amount');
const failedWriteRejections = await page.evaluate(() => window.__smokeUnhandledRejections.length);
if (failedWriteRejections) errors.push(`failed refund caused ${failedWriteRejections} unhandled rejection(s)`);
await page.evaluate(() => { window.__failIndexedDbStores = []; });
await page.getByRole('button', { name: 'Add Refund', exact: true }).click();
await page.getByRole('dialog').waitFor({ state: 'detached' });
await page.waitForTimeout(400);
const afterRefund = await page.locator('body').innerText();
// 25.50 spent − 12 refunded = 13.50 spent, so 386.50 of 400 remains.
if (!afterRefund.includes('£386.50')) {
  errors.push(`refund did not reduce category spend (expected £386.50 left)`);
}
step('refund reduces spend and credits the account');

// Split: one purchase across two categories, as separate linked rows.
await page.getByRole('button', { name: 'Bucket', exact: true }).click();
await page.getByRole('dialog').waitFor();
await page.getByLabel('Name').fill('Fun');
await page.locator('input[placeholder*="300"]').fill('200');
await page.getByRole('button', { name: 'Create bucket', exact: true }).click();
await page.getByRole('dialog').waitFor({ state: 'detached' });

if (process.env.SMOKE_MOBILE === '1') {
  await page.getByRole('button', { name: 'Expense', exact: true }).click();
} else {
  await page.keyboard.press('a');
}
await page.getByRole('dialog').waitFor();
await page.getByLabel('Amount (£)').fill('50');
await page.getByLabel('Note / merchant').fill('Big shop');
await page.getByRole('button', { name: 'Split across buckets' }).click();
await page.getByRole('button', { name: 'Add part' }).click();
const splitAmounts = page.getByLabel(/^Split part \d+ amount$/);
await splitAmounts.nth(0).fill('30');
await splitAmounts.nth(1).fill('20');
const splitCats = page.getByLabel(/^Split part \d+ bucket$/);
await splitCats.nth(0).click();
await page.getByRole('option', { name: /Groceries/ }).first().click();
await splitCats.nth(1).click();
await page.getByRole('option', { name: /Fun/ }).first().click();
await page.getByRole('button', { name: 'Add Split' }).click();
await page.getByRole('dialog').waitFor({ state: 'detached' });
await page.waitForTimeout(400);

await go('Transactions');
const txText = await page.locator('body').innerText();
if ((txText.match(/split/g) || []).length < 2) {
  errors.push('split did not produce two linked transactions');
}
step('split writes one row per category, tagged as a split');

// ── Insight ──────────────────────────────────────────────────────────────

await navigate('Home');
await page.waitForTimeout(400);
// innerText reflects CSS text-transform, so this label comes back uppercased.
const dash = await page.locator('body').innerText();
if (!/safe to spend today/i.test(dash)) errors.push('safe-to-spend hero missing');
if (!/safe to spend today\s*\n?£/i.test(dash)) errors.push('safe-to-spend shows no figure');
step('safe-to-spend hero renders');

// Category drill-down: tapping a category opens its own page.
await page.getByRole('button', { name: /^Groceries/ }).first().click();
await page.waitForTimeout(500);
const detail = await page.locator('body').innerText();
if (!(await page.locator('h1').innerText()).includes('Groceries')) {
  errors.push('category drill-down did not open');
}
for (const expected of ['In this bucket', 'Safe per day', 'Spending', 'Where it went']) {
  if (!shows(detail, expected)) errors.push(`category detail missing: ${expected}`);
}
step('category drill-down shows cycle stats, merchants and transactions');

await page.getByRole('button', { name: 'Back to buckets' }).click();
await page.waitForTimeout(400);
if (!(await page.locator('h1').innerText()).includes('Buckets')) {
  errors.push('back from a bucket did not return to Buckets');
}
step('drill-down returns to Buckets');

// Insights is four tabs, so a card being absent from the default view is no
// longer a failure — but each tab still has to render its own.
for (const [tabName, expected] of [
  ['Outlook', ['Predicted Spending', 'Income Reset Schedule']],
  ['Budget',  ['Budget Usage', 'Category Allocation']],
  ['History', ['Account Balance', 'Where Your Money Goes']],
  ['Looking Back', ['Month by month', 'Where it went']],
]) {
  await go(tabName);
  const body = await page.locator('body').innerText();
  for (const text of expected) {
    if (!shows(body, text)) errors.push(`insights ${tabName} tab missing: ${text}`);
  }
}
await go('Outlook');
step('insights tabs each render their own cards');

// ── Money concepts ───────────────────────────────────────────────────────

await go('Goals');
await page.getByRole('button', { name: 'Add your first goal' }).click();
await page.getByRole('dialog').waitFor();
await page.getByLabel('Name').fill('Holiday');
await page.getByLabel('Target amount (£)').fill('1200');
await page.getByLabel('Set aside automatically (£)').fill('100');
await page.getByRole('button', { name: 'Add Goal', exact: true }).click();
await page.getByRole('dialog').waitFor({ state: 'detached' });
await page.waitForTimeout(400);

const goalsText = await page.locator('body').innerText();
if (!shows(goalsText, 'Holiday')) errors.push('goal was not created');
if (!goalsText.includes('£1,200.00')) errors.push('goal target not shown');
step('savings goal created with an automatic contribution');

// Contributing is an earmark: progress moves, the account balance does not.
await page.getByLabel('Amount to move for Holiday').fill('300');
await page.getByRole('button', { name: 'Add', exact: true }).click();
await page.waitForTimeout(400);
const contributed = await page.locator('body').innerText();
if (!contributed.includes('£300.00')) errors.push('goal contribution not recorded');
if (!/25%/.test(contributed)) errors.push('goal progress percentage wrong');
step('contribution recorded as an earmark');

// Pending savings are held back from safe-to-spend.
await navigate('Home');
await page.waitForTimeout(500);
const dashWithGoal = await page.locator('body').innerText();
if (!/savings/i.test(dashWithGoal)) {
  errors.push('safe-to-spend does not show the pending savings commitment');
}
step('pending savings held back from safe-to-spend');

// ── Reminders ────────────────────────────────────────────────────────────

// A fresh install has never backed up, and that's worth saying.
const bell = page.getByRole('button', { name: /notifications/i });
const bellLabel = await bell.getAttribute('aria-label');
if (!/\d+ notifications/.test(bellLabel || '')) {
  errors.push(`nudge bell shows no count (aria-label was "${bellLabel}")`);
}
await bell.click();
await page.getByRole('dialog', { name: 'Notifications' }).waitFor({ timeout: 5000 });
const panel = await page.getByRole('dialog', { name: 'Notifications' }).innerText();
if (!/never backed up/i.test(panel)) {
  errors.push(`backup nudge missing from the panel:\n${panel}`);
}
step('nudge centre lists outstanding items');

// Dismissal has to survive a reload, or it isn't a dismissal.
const firstDismiss = page.getByRole('button', { name: /^Dismiss:/ }).first();
const dismissedLabel = await firstDismiss.getAttribute('aria-label');
await firstDismiss.click();
await page.waitForTimeout(500);
await page.reload({ waitUntil: 'networkidle' });
await page.waitForTimeout(800);
await page.getByRole('button', { name: /notifications/i }).click();
await page.getByRole('dialog', { name: 'Notifications' }).waitFor({ timeout: 5000 });
const afterReload = await page.getByRole('dialog', { name: 'Notifications' }).innerText();
const dismissedTitle = (dismissedLabel || '').replace(/^Dismiss:\s*/, '');
if (dismissedTitle && afterReload.includes(dismissedTitle)) {
  errors.push(`dismissed nudge came back after reload: ${dismissedTitle}`);
}
step('dismissal persists across a reload');

// ── Calendar & planning ──────────────────────────────────────────────────

await go('Calendar');

// Clicking a day opens its detail sheet.
const todayCell = page.locator('.calendar-day.today');
await todayCell.click();
await page.waitForTimeout(400);
const calText = await page.locator('body').innerText();
if (!/Add expense here/i.test(calText)) errors.push('calendar day sheet did not open');
step('calendar days open a detail sheet');

// Logging from a day should date the transaction to that day.
await page.getByRole('button', { name: 'Add expense here' }).click();
await page.getByRole('dialog').waitFor({ timeout: 5000 });
await page.getByLabel('Amount (£)').fill('7.25');
await page.getByLabel('Note / merchant').fill('From calendar');
await page.getByRole('button', { name: 'Add Expense', exact: true }).click();
await page.getByRole('dialog').waitFor({ state: 'detached' });
await page.waitForTimeout(500);

await go('Transactions');
const txList = await page.locator('body').innerText();
if (!txList.includes('From calendar')) errors.push('expense logged from the calendar is missing');
step('logging from a calendar day works');

await go('Outlook');
const fc = await page.locator('body').innerText();
if (!/Cash Flow/i.test(fc)) errors.push('cash-flow forecast missing');
if (!/(goes negative|stay in the black)/i.test(fc)) errors.push('cash-flow verdict missing');
step('cash-flow forecast renders with a verdict');

// ── Polish ───────────────────────────────────────────────────────────────

// Undo has to actually restore, or it's just a nicer-looking delete.
await go('Transactions');
const txRow = page.getByRole('button', { name: /^Edit From calendar/ });
if (await txRow.count() === 0) errors.push('test transaction missing before delete');

await page.getByRole('button', { name: /^Delete From calendar/ }).first().click();
await page.waitForTimeout(500);
if (await txRow.count() !== 0) errors.push('delete did not remove the transaction');
if (!/Deleted From calendar/.test(await page.locator('body').innerText())) {
  errors.push('no undo toast after delete');
}

await page.getByRole('button', { name: 'Undo' }).click();
await page.waitForTimeout(700);
if (await txRow.count() === 0) errors.push('undo did not restore the transaction');
step('delete shows an undo toast that actually restores');

// Keyboard shortcuts sheet.
await page.keyboard.press('?');
await page.getByRole('dialog').waitFor({ timeout: 5000 });
const shortcutText = await page.getByRole('dialog').innerText();
if (!/Command palette/.test(shortcutText)) errors.push('shortcut help sheet missing entries');
await page.getByRole('button', { name: 'Got it' }).click();
await page.waitForTimeout(300);
step('shortcut help sheet opens with "?"');

// "g then t" navigation.
await page.keyboard.press('g');
await page.keyboard.press('c');
await page.waitForTimeout(400);
if (!(await page.locator('h1').innerText()).includes('Activity')) {
  errors.push('"g then c" did not navigate to Activity');
}
if (await page.getByRole('tab', { name: 'Calendar', exact: true }).getAttribute('aria-selected') !== 'true') {
  errors.push('"g then c" landed on Activity but not on its Calendar tab');
}
step('"g then <key>" navigation reaches the right tab');

// Integrity check reports honestly on a healthy database.
await settingsTab('Data');
await page.getByRole('button', { name: /Recalculate Spend Counters/ }).click();
await page.waitForTimeout(700);
const integrity = await page.locator('body').innerText();
if (!/counters match the transaction log/.test(integrity)) {
  const detail = integrity.split('\n').filter(line => /Repaired|counters|Checked/.test(line)).join(' | ');
  errors.push(`integrity check did not report a clean result: ${detail}`);
}
step('integrity check verifies counters against the log');

// ── Storage, privacy and import ──────────────────────────────────────────

// The cards guarding the data have to render, and the storage one has to say
// something definite rather than sit on "Checking…". Each lives on the tab that
// owns it now, so each is checked from there.
const dataText = await page.locator('body').innerText();
for (const expected of ['Storage', 'Import Bank Statement']) {
  if (!shows(dataText, expected)) errors.push(`settings Data tab missing: ${expected}`);
}
if (/Checking…/.test(dataText)) errors.push('storage state never resolved');
if (!/(persistent|evictable|doesn’t expose storage persistence)/i.test(dataText)) {
  errors.push('storage card reports no persistence state');
}
await settingsTab('Privacy');
if (!shows(await page.locator('body').innerText(), 'Privacy')) errors.push('settings Privacy tab missing its card');
await settingsTab('Budget');
if (!shows(await page.locator('body').innerText(), 'Variables')) errors.push('settings Budget tab missing Variables');
step('storage, privacy and budget cards render on their own tabs');

// A default expense category, so imported rows that match no rule still have
// somewhere to go — and so this exercises the defaultCategoryId path.
await page.getByRole('combobox', { name: 'Default bucket' }).click();
await page.getByRole('option', { name: /Groceries/ }).first().click();
await page.waitForTimeout(400);
if (!/Groceries/.test(await page.locator('body').innerText())) {
  errors.push('default expense category was not set');
}
step('default expense category set');

// The statement importer is the longest new flow, so at minimum it must open,
// parse a file, and reach the review step with rows in it.
await settingsTab('Data');
await page.getByRole('button', { name: /Import Bank Statement/ }).click();
await page.getByRole('dialog').waitFor({ timeout: 5000 });
await page.setInputFiles('input[type="file"][accept*="csv"]', {
  name: 'statement.csv',
  mimeType: 'text/csv',
  buffer: Buffer.from(
    'Date,Description,Amount,Balance\n'
    + '01/07/2026,COFFEE HUT,-3.20,996.80\n'
    + '02/07/2026,TESCO STORES,-41.05,955.75\n'
    + '03/07/2026,REFUND ASOS,18.99,974.74\n',
  ),
});
await page.waitForTimeout(600);

const mapText = await page.getByRole('dialog').innerText();
if (!/Which column is which/i.test(mapText)) errors.push(`importer did not reach the mapping step:\n${mapText}`);
// The guess has to be right on an ordinary statement, or every import is manual.
if (!/2026-07-01/.test(mapText) || !/3\.20/.test(mapText)) {
  errors.push(`column mapping preview wrong:\n${mapText}`);
}
await page.getByRole('button', { name: /Review 3 rows/ }).click();
await page.waitForTimeout(500);

const reviewText = await page.getByRole('dialog').innerText();
if (!/Review before importing/i.test(reviewText)) errors.push('importer did not reach the review step');
// Description and date are editable <input>s, not text nodes — innerText()
// doesn't see their value, so read the DOM directly instead.
const reviewInputs = await page.locator('.modal-box input[type="text"]').evaluateAll(els => els.map(el => el.value));
if (!reviewInputs.some(v => /COFFEE HUT/.test(v))) errors.push(`review step lists no rows: ${JSON.stringify(reviewInputs)}`);
// £3.20 + £41.05 out, £18.99 back.
if (!/£44\.25/.test(reviewText)) errors.push(`review totals wrong:\n${reviewText}`);
if (!/£18\.99/.test(reviewText)) errors.push('refund row not recognised as money in');
// The balance column is present, so reconciliation must have an opinion.
if (!/statement closes at/i.test(reviewText)) errors.push('reconciliation not reported');
step('statement importer maps columns, reviews rows and reconciles');

await page.getByRole('button', { name: /^Import 3 transactions$/ }).click();
await page.waitForTimeout(900);

await go('Transactions');
const imported = await page.locator('body').innerText();
for (const expected of ['COFFEE HUT', 'TESCO STORES', 'REFUND ASOS']) {
  if (!shows(imported, expected)) errors.push(`imported transaction missing: ${expected}`);
}
step('imported rows land in the ledger');

// Re-importing the same file must find them all as duplicates.
await page.getByRole('button', { name: /Import Statement/ }).click();
await page.getByRole('dialog').waitFor({ timeout: 5000 });
await page.setInputFiles('input[type="file"][accept*="csv"]', {
  name: 'statement.csv',
  mimeType: 'text/csv',
  buffer: Buffer.from(
    'Date,Description,Amount,Balance\n'
    + '01/07/2026,COFFEE HUT,-3.20,996.80\n'
    + '02/07/2026,TESCO STORES,-41.05,955.75\n'
    + '03/07/2026,REFUND ASOS,18.99,974.74\n',
  ),
});
await page.waitForTimeout(600);
await page.getByRole('button', { name: /Review 3 rows/ }).click();
await page.waitForTimeout(500);
const secondPass = await page.getByRole('dialog').innerText();
if (!/Already in/i.test(secondPass)) errors.push('re-import did not flag duplicates');
if (await page.getByRole('button', { name: /^Import \d+ transactions?$/ }).isEnabled()) {
  errors.push('re-import still offers to import already-logged rows');
}
await page.getByRole('button', { name: 'Close' }).click();
await page.waitForTimeout(300);
step('re-importing the same statement imports nothing twice');

// ── A PDF statement, read as the columns it was printed in ──────────────────

await page.getByRole('button', { name: /Import Statement/ }).click();
await page.getByRole('dialog').waitFor({ timeout: 5000 });
await page.setInputFiles('input[type="file"][accept*="pdf"]', {
  name: 'statement.pdf',
  mimeType: 'application/pdf',
  buffer: statementPdf([
    ['01 Aug 2026', 'DEB', 'COSTA COFFEE', '3.20', '', '996.80'],
    ['02 Aug 2026', 'DEB', 'ALDI STORES', '41.05', '', '955.75'],
    ['03 Aug 2026', 'FPI', 'REFUND VINTED', '', '18.99', '974.74'],
  ]),
});
// pdf.js loads its worker on demand, so this step is slower than the CSV one.
await page.getByRole('button', { name: /^Import \d+ transactions?$/ }).waitFor({ timeout: 30000 });

const pdfReview = await page.getByRole('dialog').innerText();
if (!/using your statement’s own columns/i.test(pdfReview)) {
  errors.push(`PDF was not read as columns:\n${pdfReview}`);
}
if (!/Paid out/.test(pdfReview) || !/Paid in/.test(pdfReview)) {
  errors.push(`money columns not named in the review:\n${pdfReview}`);
}
// The running balance is the only check available on a phone, and it has to
// pass on a statement whose own arithmetic is consistent.
if (!/adds up on every row/i.test(pdfReview)) {
  errors.push(`running balance did not verify:\n${pdfReview}`);
}
// £3.20 + £41.05 out, £18.99 in — separate columns, so direction comes from
// the column a row's amount sits in rather than from a sign it doesn't have.
if (!/£44\.25/.test(pdfReview)) errors.push(`PDF spending total wrong:\n${pdfReview}`);
if (!/£18\.99/.test(pdfReview)) errors.push('money-in column not read as a refund');
if (/BALANCE CARRIED FORWARD/i.test(pdfReview)) errors.push('carried-forward row was offered as a transaction');

const pdfInputs = await page.locator('.modal-box input[type="text"]').evaluateAll(els => els.map(el => el.value));
if (!pdfInputs.some(v => /COSTA COFFEE/.test(v))) errors.push(`PDF review lists no rows: ${JSON.stringify(pdfInputs)}`);
if (pdfInputs.some(v => /^DEB /.test(v))) errors.push(`payment-type code left in a description: ${JSON.stringify(pdfInputs)}`);

await page.getByRole('button', { name: 'Close' }).click();
await page.waitForTimeout(300);
step('PDF statement read as real columns, with money in and out told apart');

// ── Cross-referencing a drifted row by hand ─────────────────────────────────
//
// The case the whole three-pile flow exists for: a statement row that is the
// same purchase as something already logged, on a different day, which no rule
// may settle on its own. It has to reach the "needs checking" pile, be
// answerable one row at a time against the actual transaction it matches, and
// drop out of the import when answered.

await page.getByRole('button', { name: /Import Statement/ }).click();
await page.getByRole('dialog').waitFor({ timeout: 5000 });
await page.setInputFiles('input[type="file"][accept*="csv"]', {
  name: 'drifted.csv',
  mimeType: 'text/csv',
  buffer: Buffer.from(
    'Date,Description,Amount\n'
    + '03/07/2026,COFFEE HUT LONDON,-3.20\n'     // same £3.20 logged on 01/07
    + '20/07/2026,SOMETHING BRAND NEW,-9.99\n',
  ),
});
await page.waitForTimeout(600);
await page.getByRole('button', { name: /Review 2 rows/ }).click();
await page.waitForTimeout(500);

const piles = await page.getByRole('dialog').innerText();
if (!/needs checking . 1/i.test(piles)) errors.push(`drifted row did not reach "needs checking":\n${piles}`);
if (!/needs adding . 1/i.test(piles)) errors.push(`new row did not reach "needs adding":\n${piles}`);
// The match has to name what it matched, or there is nothing to check against.
if (!/COFFEE HUT/.test(piles)) errors.push(`match did not name the logged transaction:\n${piles}`);

// The row that needs checking is *not* in the import until someone says so —
// the new row is, and the button must promise only that. Getting this wrong is
// how a review screen ends up importing rows the reader deliberately flagged.
await page.getByRole('button', { name: /^Import 1 transaction$/ }).waitFor({ timeout: 3000 });
if (!/not being imported yet/i.test(piles)) {
  errors.push(`review did not say the flagged row is held back:\n${piles}`);
}

// …and accepting the pile wholesale is one tap, so holding rows back never
// turns into fourteen questions for someone who has already read the list.
await page.getByRole('button', { name: /Import it anyway/ }).click();
await page.waitForTimeout(300);
await page.getByRole('button', { name: /^Import 2 transactions$/ }).waitFor({ timeout: 3000 });
step('a flagged row is held back until accepted, and accepting is one tap');

// Put it back in the needs-checking pile to answer it properly below.
await page.getByRole('combobox', { name: /What to do with COFFEE HUT/i }).selectOption('needsChecking');
await page.waitForTimeout(300);

await page.getByRole('button', { name: /Check it one by one/ }).click();
await page.waitForTimeout(400);
const checking = await page.getByRole('dialog').innerText();
if (!/Check 1 of 1/.test(checking)) errors.push(`check step did not open on the row:\n${checking}`);
if (!/same amount, already logged/i.test(checking)) errors.push(`check step offered no candidate:\n${checking}`);

// Tapping the candidate is the answer: this row is that transaction. Scoped to
// the dialog — the Transactions list behind the overlay has a COFFEE HUT row of
// its own, and it is pinned out of view while a modal is open.
await page.getByRole('dialog').getByRole('button', { name: /COFFEE HUT/ }).first().click();
await page.waitForTimeout(300);
await page.getByRole('button', { name: /Back to the list/ }).click();
await page.waitForTimeout(400);

const settled = await page.getByRole('dialog').innerText();
if (!/already in . 1/i.test(settled)) errors.push(`answered row did not move to "already in":\n${settled}`);
if (/needs checking . \d/i.test(settled)) errors.push(`row stayed in "needs checking" after being answered:\n${settled}`);
// Answering "already in" has to take it out of the import, not just relabel it.
await page.getByRole('button', { name: /^Import 1 transaction$/ }).waitFor({ timeout: 3000 });

await page.getByRole('button', { name: 'Close' }).click();
await page.waitForTimeout(300);
step('a drifted row is checked by hand against the transaction it matches');

// ── Appearance ───────────────────────────────────────────────────────────
//
// The one thing unit tests cannot check about the theming engine: that the
// attributes it writes are actually answered by a stylesheet. `applyAppearance`
// is tested in isolation, but a palette whose CSS block was never written, or a
// surface finish whose tokens nothing reads, would pass every unit test and
// paint exactly the same page.

await settingsTab('Appearance');
const paintedBg = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim());
const paintedAccent = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim());
const cardShadow = () => page.evaluate(() => {
  const card = document.querySelector('.card');
  return card ? getComputedStyle(card).boxShadow : '';
});

const beforeAccent = await paintedAccent();
await page.getByText('More ways to make it yours').click(); // the disclosure holds finishes and the rest
await page.getByRole('radio', { name: 'Ember', exact: true }).click();
await page.waitForTimeout(400);
if (await paintedAccent() === beforeAccent) errors.push('choosing a palette did not repaint --accent');
if (await page.evaluate(() => document.documentElement.dataset.palette) !== 'ember') {
  errors.push('palette attribute was not written to <html>');
}

// Outline is the finish with no shadow at all — the cheapest proof that the
// surface tokens reach a real card rather than only the settings preview.
const islandShadow = await cardShadow();
await page.getByRole('button', { name: /^Outline/ }).click();
await page.waitForTimeout(400);
if (await cardShadow() === islandShadow) errors.push('the Outline finish did not change how a card is painted');
await page.getByRole('button', { name: /^Islands/ }).click();
await page.waitForTimeout(300);

// A custom palette has no stylesheet block; its tokens are written inline.
const beforeCustom = await paintedBg();
await page.getByRole('radio', { name: 'Custom', exact: true }).click();
await page.waitForTimeout(400);
if (await paintedBg() === beforeCustom) errors.push('the custom palette did not repaint the page');
if (!(await page.evaluate(() => document.documentElement.style.getPropertyValue('--accent')))) {
  errors.push('the custom palette wrote no inline accent token');
}

// …and switching back has to clear them again, or the inline value outranks
// every [data-palette] block for good.
await page.getByRole('radio', { name: 'Tide', exact: true }).click();
await page.waitForTimeout(400);
if (await page.evaluate(() => document.documentElement.style.getPropertyValue('--accent'))) {
  errors.push('inline custom tokens survived a switch back to a curated palette');
}

// The preference has to outlive a reload, painted before React runs.
await page.getByRole('radio', { name: 'Light' }).click();
await page.waitForTimeout(400);
await page.reload({ waitUntil: 'networkidle' });
await page.waitForTimeout(800);
if (await page.evaluate(() => document.documentElement.dataset.theme) !== 'light') {
  errors.push('the saved theme was not applied on the next load');
}
await settingsTab('Appearance');
await page.getByRole('radio', { name: 'Dark' }).click();
await page.waitForTimeout(400);
step('palette, finish, custom palette and scheme all repaint and survive a reload');

// ── Looking back ─────────────────────────────────────────────────────────

await go('Looking Back');
const review = await page.locator('body').innerText();
for (const expected of ['Month by month', 'Where it went', 'Who got it', 'Spent', 'Kept']) {
  if (!shows(review, expected)) errors.push(`review view missing: ${expected}`);
}
// Switching the window must not blank the page.
await page.getByRole('button', { name: '3 months', exact: true }).click();
await page.waitForTimeout(500);
if (!shows(await page.locator('body').innerText(), 'Month by month')) {
  errors.push('review view broke when the window changed');
}
step('looking-back view renders and survives a window change');

// ── Debt interest ────────────────────────────────────────────────────────

await go('Goals');
await page.getByRole('button', { name: '+ Add Goal' }).click();
await page.getByRole('dialog').waitFor({ timeout: 5000 });
await page.getByRole('button', { name: 'Paying off' }).click();
await page.getByLabel('Name').fill('Credit card');
await page.getByLabel('Total owed (£)').fill('1000');
await page.getByLabel('Interest rate (APR %)').fill('24');
await page.getByLabel('Set aside automatically (£)').fill('100');
await page.waitForTimeout(400);

const debtModal = await page.getByRole('dialog').innerText();
// £1000 at £100/month is 10 payments without interest; with 24% APR it is more.
if (!/interest/i.test(debtModal)) errors.push(`debt modal shows no interest preview:\n${debtModal}`);
if (/\b10 × month\b/.test(debtModal)) errors.push('debt preview ignored the interest');
await page.getByRole('button', { name: 'Add Debt', exact: true }).click();
await page.getByRole('dialog').waitFor({ state: 'detached' });
await page.waitForTimeout(600);

const goalsAfter = await page.locator('body').innerText();
if (!/24% APR/.test(goalsAfter)) errors.push('debt card does not show its APR and interest cost');
step('debt goal models interest rather than dividing the balance');

// ── Budget config import ──
// The importer is the one flow that rewrites every allowance at once, so it has
// to be exercised end to end: parse, validate against the live account, preview,
// stage, and cancel. The config is built from the ids actually in IndexedDB
// rather than hard-coded, since an `update` that names the wrong id is exactly
// what validation is supposed to reject.
await settingsTab('Data');

const configPayload = await page.evaluate(async () => {
  const open = () => new Promise((resolve, reject) => {
    const request = indexedDB.open('FinanceApp');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const readAll = (database, table) => new Promise((resolve, reject) => {
    const req = database.transaction(table, 'readonly').objectStore(table).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  const database = await open();
  const [accounts, incomes, categories] = await Promise.all([
    readAll(database, 'accounts'), readAll(database, 'incomes'), readAll(database, 'categories'),
  ]);
  const account = accounts[0];
  const income = incomes[0];
  const scoped = categories.filter(c => Number(c.accountId) === Number(account.id));

  // Keep every existing category at its current allowance, then add one
  // residual that absorbs whatever income is left — so the plan allocates
  // exactly 100% and the allocation check has something real to verify.
  const held = scoped.reduce((sum, c) => sum + (Number(c.allowance) || 0), 0);
  const residual = Math.round((income.amount - held) * 100) / 100;

  return {
    incomeName: income.name,
    incomeAmount: income.amount,
    residual,
    config: {
      schemaVersion: 1,
      kind: 'finesse.categoryConfig',
      targetAccountId: account.id,
      applyAt: 'next-cycle',
      baselineIncome: { id: income.id, name: income.name, amount: income.amount },
      variables: [{ action: 'create', id: null, name: 'SmokeRate', value: residual }],
      categories: [
        ...scoped.map((c, index) => ({
          action: 'update',
          id: c.id,
          name: `${c.name} Renamed`,
          renamedFrom: c.name,
          allowance: Math.round((Number(c.allowance) || 0) * 100) / 100,
          sortOrder: index + 1,
        })),
        {
          action: 'create',
          id: null,
          name: 'Smoke Savings',
          allowance: residual,
          allowanceFormula: '$SmokeRate',
          rollover: true,
          sortOrder: scoped.length + 1,
        },
      ],
      validation: { expectedIncomeTotal: income.amount, expectedAllowanceTotal: income.amount },
      importerNotes: ['Built by the smoke test from the live account.'],
    },
  };
});

// A malformed file must be rejected in the preview, with nothing staged.
await page.getByRole('button', { name: /Import Budget Config/ }).click();
await page.getByRole('dialog').waitFor({ timeout: 5000 });
// Scoped to the dialog: Settings' own backup importer also takes a .json file.
const configInput = page.getByRole('dialog').locator('input[type="file"]');
await configInput.setInputFiles({
  name: 'broken.json',
  mimeType: 'application/json',
  buffer: Buffer.from(JSON.stringify({ ...configPayload.config, kind: 'finesse.backup' })),
});
await page.waitForTimeout(600);

const rejected = await page.getByRole('dialog').innerText();
if (!/cannot be imported/i.test(rejected)) errors.push(`bad config was not rejected:\n${rejected}`);
if (!/Nothing has been changed/i.test(rejected)) errors.push('rejection does not say the data is untouched');
if (await page.getByRole('button', { name: /Stage for next payday/ }).isEnabled()) {
  errors.push('a config that failed validation can still be staged');
}
step('budget config importer rejects a malformed file without staging it');

// The same config, valid: it must preview, name the renames, and balance.
await configInput.setInputFiles({
  name: 'budget.json',
  mimeType: 'application/json',
  buffer: Buffer.from(JSON.stringify(configPayload.config)),
});
await page.waitForTimeout(600);

const preview = await page.getByRole('dialog').innerText();
if (!/Nothing changes today/i.test(preview)) errors.push('preview does not say the change is staged');
if (!/was “Groceries”/.test(preview)) errors.push(`preview does not mark the rename:\n${preview}`);
if (!/Smoke Savings/.test(preview)) errors.push('preview omits the created category');
if (!/keeps/.test(preview)) errors.push('preview does not mark the keep-mode bucket');
if (!/100%/.test(preview)) errors.push(`preview does not report a fully allocated budget:\n${preview}`);
step('budget config previews the diff and reports a fully allocated budget');

await page.getByRole('button', { name: /Stage for next payday/ }).click();
await page.getByRole('dialog').waitFor({ state: 'detached' });
await page.waitForTimeout(800);

// Staging must change nothing yet — the banner says when it will.
const staged = await page.locator('body').innerText();
if (!/New budget applies on/i.test(staged)) errors.push(`no staged-budget banner:\n${staged}`);
if (/Groceries Renamed/.test(staged)) errors.push('staging applied the config immediately');
step('staging shows a banner and leaves the current cycle untouched');

await navigate('Home');
await page.waitForTimeout(500);
if (!/New budget applies on/i.test(await page.locator('body').innerText())) {
  errors.push('staged-budget banner does not follow the user across views');
}

await page.getByRole('button', { name: 'Cancel', exact: true }).first().click();
await page.getByRole('button', { name: 'Discard' }).click();
await page.waitForTimeout(800);
if (/New budget applies on/i.test(await page.locator('body').innerText())) {
  errors.push('cancelling a staged budget left the banner up');
}
step('a staged budget can be cancelled before it lands');

// ── Encryption ───────────────────────────────────────────────────────────
// Left until last because it changes how every read works from here on. The
// point of doing it in a real browser is the part unit tests can't reach: that
// the app comes back up against a sealed database after a reload, with the key
// gone and only the passphrase to open it.

await settingsTab('Privacy');

const encryptCard = page.locator('text=Encrypt this device').first();
if (!await encryptCard.count()) errors.push('encryption card is missing from Settings');

await page.locator('#encrypt-backed-up').check();
await page.locator('#encrypt-secret').fill(SMOKE_PASSPHRASE);
await page.locator('#encrypt-confirm').fill(SMOKE_PASSPHRASE);

// The strength line has to speak up about what was typed, not sit silent.
if (!/could try every possibility/i.test(await page.locator('body').innerText())) {
  errors.push('no strength estimate shown for the chosen secret');
}

await page.getByRole('button', { name: /Encrypt this device/ }).click();
// Argon2 is deliberately slow, and then every row is rewritten.
await page.getByText(/written this code down/i).waitFor({ timeout: 60000 });
step('encryption enabled and a recovery code shown');

const codeText = await page.locator('body').innerText();
const codeMatch = codeText.match(/[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){5}/);
if (!codeMatch) errors.push('no recovery code was displayed');
await page.locator('#recovery-saved').check();
await page.getByRole('button', { name: 'Done', exact: true }).click();
await page.waitForTimeout(500);

if (!/This device is encrypted/i.test(await page.locator('body').innerText())) {
  errors.push('settings does not report the device as encrypted');
}

// The real test: a cold start against sealed rows.
await page.reload({ waitUntil: 'networkidle' });
await page.getByText(/Enter your passphrase/i).waitFor({ timeout: 15000 });
const lockedBody = await page.locator('body').innerText();
if (/Salary/.test(lockedBody)) errors.push('locked screen leaked data from the database');
step('a reload comes back locked, with nothing rendered behind it');

await page.locator('#unlock-secret').fill('definitely-wrong-secret');
await page.getByRole('button', { name: /Unlock/ }).click();
await page.waitForTimeout(3000);
if (!/didn’t unlock it/i.test(await page.locator('body').innerText())) {
  errors.push('a wrong passphrase was not rejected');
}
step('the wrong passphrase is refused');

await page.locator('#unlock-secret').fill(SMOKE_PASSPHRASE);
await page.getByRole('button', { name: /Unlock/ }).click();
await page.getByRole('button', { name: 'Home', exact: true }).waitFor({ timeout: 30000 });
await page.waitForTimeout(800);

const unlockedBody = await page.locator('body').innerText();
if (!/Groceries/.test(unlockedBody)) errors.push('data did not come back after unlocking');
step('the right passphrase decrypts the database and the app renders');

// And back off again, leaving the data intact.
await settingsTab('Privacy');
await page.locator('#vault-current').fill(SMOKE_PASSPHRASE);
await page.getByRole('button', { name: /Turn off/ }).click();
await page.getByRole('button', { name: /Turn it off/ }).click();
await page.waitForTimeout(4000);
if (!/Encrypt this device/i.test(await page.locator('body').innerText())) {
  errors.push('encryption could not be turned off again');
}
await go('Transactions');
if (!/Coffee|Groceries|Smoke/i.test(await page.locator('body').innerText())) {
  errors.push('transactions did not survive decryption');
}
step('encryption can be turned off, leaving the ledger readable');

await browser.close();

if (errors.length) {
  console.error('\n✗ smoke test failed:\n' + errors.map(e => `  - ${e}`).join('\n'));
  process.exit(1);
}
console.log('\n✓ smoke test passed with no console errors');

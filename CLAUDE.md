# CLAUDE.md — Finesse Finance App

This file gives AI assistants the context needed to work effectively on this codebase. Read it before making any changes.

---

## What this project is

A personal finance PWA (Progressive Web App) for a single user. It runs entirely in the browser — no backend, no authentication, no network calls at runtime. Data lives in IndexedDB via Dexie.js. The app is deployed as a static site and installed on iPhone via Safari's "Add to Home Screen".

**Do not add a backend, database server, or authentication system.** The local-first architecture is intentional.

---

## Tech stack

- **React 19** with Vite 8
- **Dexie 4** + **dexie-react-hooks** for IndexedDB
- **Tailwind CSS 4** (via `@tailwindcss/vite` plugin — no `tailwind.config.js` needed)
- **Recharts 3** for charts
- **lucide-react** for icons
- **date-fns 4** for date arithmetic
- **pdfjs-dist** to read a PDF statement's own text layer; **tesseract.js** to OCR a photo, screenshot or scanned page — both loaded on demand (`import()`), never from the main bundle, and both self-hosted under `public/tesseract/` rather than fetched from a CDN (see "Statement OCR" below)
- **@fontsource** for DM Sans, self-hosted for the same reason — see "Styling rules"
- **A design system shared byte-for-byte with [Finesse Fit](https://github.com/TheCharlesChristy/finesse-fit)** — see [DESIGN_SYSTEM.md](DESIGN_SYSTEM.md)

---

## Project structure

```
src/
├── App.jsx               # Root: routing, modal state, auto-reset orchestration, all handlers
├── db.js                 # Dexie schema + every database helper function
├── utils.js              # Pure functions only — cycles, scheduling, forecasting, formatting
├── index.css             # All styling. Everything above the app-specific marker is
│                         #   SHARED verbatim with Finesse Fit — see DESIGN_SYSTEM.md
├── theme/                # SHARED — the appearance model and the OKLCH palette generator
│   ├── palettes.js       #   the curated catalogue (names only; colours live in index.css)
│   ├── custom.js         #   hue/harmony/intensity/tint → six OKLCH tokens
│   ├── appearance.js     #   the model, normalisation, applying it to <html>
│   └── useAppearance.js  #   the hook App.jsx calls once
├── csv.js                # Pure: bank-statement parsing (CSV, a PDF's own column
│                         #   geometry, and free-form OCR text), column mapping,
│                         #   dedupe (same-day and date-tolerant), reconciliation
├── ocr.js                # pdf.js text extraction + Tesseract OCR, both self-hosted, both lazy-loaded
├── budgetConfig.js       # Pure: budget-config validation and the staged preview diff
├── prediction.js         # Pure: Monte Carlo spend simulation and backtesting
├── storage.js            # navigator.storage: persistence + quota
├── share.js              # navigator.share for exports, with a download fallback
├── lock.js               # PIN derivation (PBKDF2) and re-lock timing — screen lock only
├── vault.js              # The encryption key: Argon2id, wrapping, recovery codes
├── dbCrypto.js           # Dexie middleware that seals rows under the key
├── receipts.js           # Receipt image compression before storage
├── notifications.js      # Opt-in OS notifications for high-severity nudges
├── pwa.js                # Service worker registration and manual update
├── hooks/
│   └── useFinesseData.js # Every useLiveQuery call, in one place. Called only by App.jsx
├── views/                # Lazy-loaded from App.jsx. Six are in NAV; the rest are
│   │                     #   panels the consolidated three render as tabs.
│   ├── Dashboard.jsx         # NAV — "Home": safe-to-spend, buckets, recent
│   ├── Buckets.jsx           # NAV — tabs: Buckets | Income
│   ├── BucketDetail.jsx      # not in NAV — opened by tapping a bucket (view id `categoryDetail`)
│   ├── Accounts.jsx          # a Settings tab (`accountsPanel` prop), not in NAV
│   ├── Activity.jsx          # NAV — tabs: Transactions | Calendar | Subscriptions
│   │   ├── Transactions.jsx
│   │   ├── Calendar.jsx
│   │   └── Subscriptions.jsx
│   ├── Insights.jsx          # NAV — tabs: Outlook | Budget | History | Looking Back
│   │   ├── Forecasting.jsx   #   the first three; takes its section as a `tab` prop
│   │   └── Review.jsx        #   "Looking Back" — long-range retrospective
│   ├── GoalsWishlist.jsx     # NAV — tabs: Goals | Wishlist
│   │   ├── Goals.jsx         #   savings pots and debts
│   │   └── Wishlist.jsx
│   └── Settings.jsx          # NAV — tabs: Appearance | Budget | Privacy | Data | About
├── components/
│   ├── bucket.jsx        # BucketRow — one bucket as a hairline list row
│   ├── QuickAdd.jsx      # Floating "log an expense" button (mobile)
│   ├── CommandPalette.jsx # ⌘K: jump to a view, run an action, find a transaction
│   ├── NudgeCenter.jsx   # Bell: what needs attention, from buildNudges()
│   ├── Wizard.jsx        # Guided first run — income, then a starter category pack
│   ├── modals/           # Modal dialogs, split by domain
│   │   ├── index.js      #   barrel — import modals from here, never the files directly
│   │   ├── shared.jsx    #   IncomeAllocationEditor, FormulaInput, ColourPicker, PALETTE…
│   │   ├── transaction.jsx, category.jsx, income.jsx, subscription.jsx,
│   │   ├── statement.jsx #   bank-statement import: map columns → review → commit
│   │   ├── budgetConfig.jsx #  budget-config import: validate → preview diff → stage
│   │   └── wishlist.jsx, data.jsx, budget.jsx, goal.jsx
│   ├── CategorySelect.jsx, DateInput.jsx  # custom accessible form controls
│   ├── LockScreen.jsx    # PIN / passphrase gate, rendered *instead of* the app
│   ├── EncryptionSettings.jsx # Turning encryption on and off, and the recovery code
│   ├── VariablesSettings.jsx  # Named values for allowance formulas — a Settings card
│   ├── ReceiptField.jsx, ReceiptViewer.jsx, useBlobUrl.js
│   ├── AppShell.jsx      # SHARED — sidebar + mobile tab bar + "More" sheet
│   ├── AppearanceSettings.jsx # SHARED — the palette / finish / density panel
│   ├── ui.jsx            # SHARED — Modal, Card, Field, Stat, Meter, Banner, Tabs, Portal…
│   ├── useDialog.jsx     # Promise-based confirm / alert / prompt
│   └── Toast.jsx         # Transient confirmations with an optional Undo action
└── __tests__/            # Vitest: utils / csv / prediction (pure),
                          #   db + encryption (fake-indexeddb),
                          #   platform (browser-API modules)
```

`scripts/smoke.mjs` (`npm run smoke`) drives a real browser through the core
flow against a running preview build. Unit tests can't catch a broken lazy
import or a crashing view; that can.

---

## Architecture rules

### Data flow

All database reads happen in `hooks/useFinesseData.js`, which `App.jsx` calls once. Data is passed down to views as props. Views call prop callbacks for mutations — they do not import from `db.js` directly. The one exception is `deleteTransaction` and `deleteWishlistItem`, which are passed directly as callbacks since they take only an ID.

```
useFinesseData (useLiveQuery) → App.jsx → props → views → callbacks → db.js → IndexedDB
                                                                          ↓
                                                        useLiveQuery re-renders automatically
```

Do not add `useLiveQuery` calls inside views. New live reads go in `useFinesseData.js` and reach views as props. Every query there must be scoped by `accountId` — `accounts`, `accountTransfers` and `netWorth` are the only deliberate exceptions, each being meaningless scoped to a single account. `netWorth` returns a computed summary rather than raw rows, so unscoped transactions and goals can't leak into props where a scoped view might use them by mistake; keep that shape for any future exception.

### Database helpers

All DB operations live in `db.js`. When adding a new operation:

1. Write a named async function (not a method on `db`)
2. Export it
3. Import it in `App.jsx`

The `categories.spent` field is a **counter maintained by the helpers**, not derived from transactions at query time. `addTransaction` increments it, `deleteTransaction` decrements it, `resetBudget` zeros it. Do not recompute it by scanning transactions — keep this pattern.

### Settings — patch one field, don't write the row back

The settings row holds the user's own preferences next to machine-managed state
the reset path rewrites on its own schedule: `stagedBudgetConfig`, `lastReset`,
`budgetConfigUndo`, `notifiedNudges`. So `saveSettings({ ...settings, oneField })`
does not write one field — it writes *every* field, at whatever values the
spread copy was taken with, and silently undoes anything that landed since.

**Use `patchSettings(accountId, changes)` for any write that changes some of the
row.** It merges inside IndexedDB, so nothing the caller didn't name can be
clobbered. `saveSettings` is the replace-the-whole-row primitive underneath it
and currently has no callers outside the tests — reach for it only when the
caller really does hold the entire current row, which in practice means never
from a view.

This is not a style preference. A Settings toggle carrying a React snapshot of
the row put an already-applied `stagedBudgetConfig` back after the apply had
cleared it, leaving the account with a live budget *and* the same config still
queued to apply again at the next reset. Views send the fields they changed,
never a copy of `settings`.

### Pure utils

`utils.js` contains only pure functions. No Dexie imports, no React hooks, no side effects. If you need a new calculation, add it here as a named export.

### Budget cycles — use `getCategoryCycle`

A category's spend counter is reset by whichever **income** funds it, not by the
account-wide `settings` schedule. `getCategoryCycle(category, incomes, settings)`
returns `{ start, end, freq, days, elapsed, remaining }` and is the single
source of truth. Anything that needs "this period" — burn rate, projections,
upcoming subscription cost, wishlist timing, safe-to-spend — must go through it.

Reaching for `settings.payDayOfMonth` or `settings.lastReset` directly is almost
always a bug: it silently assumes one monthly income.

### Two denominations — don't mix them

Money in Finesse comes in two units, and adding them together is meaningless:

- **Per cycle** — `category.allowance`, `spent`, `income.amount`. A category
  funded by a weekly wage holds a *weekly* allowance. Correct for "what's left
  to spend right now".
- **Normalised** — `getNormalisedIncomeTotal`, `getNormalisedCategoryAllowance`,
  `getNormalisedAllowanceTotal`. Required whenever income is compared against
  budget, or figures from different pay frequencies are summed.

`getUnallocatedIncomeTotal(incomes, categories)` computes free income per source
rather than subtracting two mixed-unit totals — use it for any "spare money" pool.

### Transaction direction — use `getSignedAmount`

`transactions.amount` is **always stored positive**; `transactions.type`
(`'expense'` | `'refund'`) carries the direction. A refund reduces its
category's spend and credits the account.

Anything that totals transactions must go through `getSignedAmount(tx)`, or
refunds get counted as spend. This applies to filtered totals, monthly history,
cumulative overspend, CSV export and counter rebuilds.

Splits are N ordinary transactions sharing a `splitGroupId` — not a parent row
with children — so every existing query, filter and reset handles them with no
special-casing, and a single part can be edited or deleted on its own.

### Statement reconciliation — three piles, and who decides each one

A bank doesn't post a transaction the day it happened: a card purchase clears
a day or two later, a weekend purchase clears the following Monday, a direct
debit can lag longer still. `buildImportRows` in `csv.js` (shared by the CSV
and OCR statement-import paths) therefore matches on amount within a
`dateToleranceDays` window (default 3, adjustable in the review step), not
just the exact day.

**One index, one ranked answer.** Every candidate comes out of a single map
bucketed by amount to the penny, and `rankMatches` orders them by description
similarity, closeness in date, and whether the direction agrees. There used to
be three passes with three different notions of a match, and the only one that
could say *what* it had matched was the one that ran last — so a row could be
excluded as "Already logged" without naming the transaction it supposedly
duplicated, which is unfalsifiable from the user's side. A row now carries
`matches`: the actual candidates, `id` and all.

Three outcomes, and the rule is about **who is entitled to decide**:

- **Already in** (`ROW_DUPLICATE`, excluded). Same day, same amount, same
  direction, and a recognisable name — `descriptionSimilarity` at or above
  `SIMILAR_DESCRIPTION`, not an identical string. That loosening matters: the
  bank writes "TESCO STORES 3294 LONDON GB" and the user typed "Tesco", and
  demanding equality is why a statement read after a week of hand-typing came
  back full of rows already in the ledger.
- **Needs checking** (`ROW_SIMILAR`, included). Everything else the pass found.
- **Needs adding** (`ROW_NEW`, included). Nothing looked like it.

**A cross-date match is never allowed to auto-exclude a row.** A daily coffee,
a weekly petrol fill-up, any same-amount purchase at the same merchant a few
days apart is exactly what a genuine repeat transaction looks like, and
silently dropping one would be worse than asking. It always comes back
"needs checking".

What makes that bearable is that the asking is now a real place rather than a
sentence in a list. The review step groups rows into those three piles, a
`<select>` on each row moves it between them, and `BUCKETS` in `statement.jsx`
ties pile to `status` **and** to `include` — one control for one decision,
because two controls for one decision is how a review screen ends up promising
to import eight rows and importing five. The `check` step then walks the
"needs checking" pile one row at a time: the statement row, the transactions it
could already be, and three answers.

**`findNearbyTransactions` is the point of that screen, not a garnish.** The
automatic pass only ever considers the same amount to the penny — the right bar
for a decision made without asking, and useless the moment a person wants to
settle a row by eye. A purchase typed as £12.50 when the card took £12.49, one
statement line covering a split, a tip added afterwards: no rule will ever put
those in front of anyone, and all of them are obvious to whoever made the
purchase. So the check step also offers *every* transaction within a week of
the row, whatever it cost.

**If you add another way to bring transactions in, route it through
`buildImportRows`.** It is the one place this reconciliation logic lives;
duplicating the date-window scan elsewhere means the two forget to agree.

### Statement OCR — self-hosted, lazy-loaded, and why

`ocr.js` reads a PDF's own text layer with pdf.js where one exists, and falls
back to Tesseract (a scanned page, a photo, a screenshot) only where it
doesn't — `hasUsableTextLayer` in `csv.js` is the pure predicate that decides
which. `parseStatementText` (also `csv.js`, pure) turns whatever text comes
back into the same `{ rows, mapping }` shape `parseCsv` produces, so
`buildImportRows` and the review UI never know which path a row came from.

Four things worth preserving if you touch this:

- **A PDF's text layer has no lines of its own — `linesFromContent` in
  `csv.js` reconstructs them** (and `textFromContent` flattens those to text).
  `pdf.js`'s `getTextContent()` returns text as
  a flat list of runs positioned by (x, y), not pre-split into lines; naively
  joining `items.map(i => i.str)` with spaces collapses an entire page into
  one run-on string. That isn't a subtle formatting glitch — `parseStatementText`
  is line-based, so it silently finds at most one date (whichever came first
  on the page) and treats everything else, every other transaction, as
  unreadable trailing noise. A one-line test PDF hides this completely; only
  a real multi-row statement exposes it, which is exactly how it shipped once
  before being caught. Lines must be found by clustering items on `y` within
  a small tolerance *before* ordering by `x` — sorting on `(y, x)` together
  lets the same sub-point jitter that separates two real lines also reorder
  the words *within* one line, since two runs on the same baseline rarely
  share an identical y. `textFromContent`'s tests in `csv.test.js` pin this
  down with a synthetic multi-row `content.items` array; run any change past
  them, not just a single-line fixture.
- **Both libraries are dynamically imported**, never a static import from
  `ocr.js`'s callers. pdf.js and Tesseract together are hundreds of KB of
  JS plus several MB of wasm and language data that almost no session ever
  needs; a static import would put all of it in every page load.
- **Nothing is fetched from a CDN.** The worker script, the wasm core and the
  English `traineddata` are committed under `public/tesseract/` and served
  same-origin — the default for both libraries is a third-party CDN, which
  would send a statement's contents off-device and break the "no network
  calls at runtime" rule this app is built on. `vite.config.js` excludes
  `public/tesseract/**` and the `vendor-pdf`/`vendor-ocr` script chunks from
  the service worker's precache (they're multi-megabyte and rarely needed),
  but adds a `runtimeCaching` rule so the first real use caches them for
  offline reuse after that. (It used to say "the same pattern already used for
  Google Fonts"; the fonts are self-hosted now and that rule is gone.)
- **Only the SIMD build of tesseract-core is shipped**, and `ocr.js` points
  `corePath` at that exact file rather than a directory. Tesseract's own
  feature-detection otherwise reaches for a "relaxed SIMD" build this app
  doesn't ship, which would 404 on a browser that happens to support it.
- **A genuine SIMD incompatibility is confirmed before the core is even
  fetched, never guessed from a caught exception.** `ocr.js` calls `simd()`
  from `wasm-feature-detect` (a real dependency of tesseract.js already, now
  also a direct one) first, and only throws `OcrUnsupportedError` — the one
  case the review UI shows as "isn't supported" — if that comes back false.
  Essentially every device still receiving updates supports WASM SIMD, so a
  `WebAssembly.CompileError` reaching `createWorker` after that check has
  passed is almost certainly a truncated download, not an incompatible
  device — 2.86MB of core plus 3.9MB of glue is a lot to ask a phone on a
  shaky connection for in one piece, and a response that got cut off
  mid-download can be cached and replayed forever by the `runtimeCaching`
  rule above, since `CacheFirst` never re-validates against the network.
  `ocr.js` evicts that cache entry on exactly this error before rethrowing,
  so the retry the caller offers actually fetches fresh instead of failing
  the same way indefinitely. **Never fold this back into guessing from
  `error.message`** — that was the previous design, and it reported a
  working iPhone as "not supported" for what was really a bad download.

That still wasn't the end of it: a real bank-generated PDF is far more
complex than anything hand-built for a test fixture, and both `pdf.js` and
Tesseract can fail deep inside code this app doesn't own, on a real
statement, in ways no synthetic PDF exposes. `withStage` in `ocr.js` wraps
every named step (opening the PDF, reading each page, rendering a page for
OCR, recognising it) so a failure names *which* step broke, not just that
one did — the only diagnosis a phone with no attached devtools can give.
Three things follow from that:

- **One bad page must not cost transactions already read from good ones.**
  `extractPdfText` catches per page, not once around the whole loop, and
  only throws outright if every page failed; a partial result surfaces as a
  warning naming the failed pages, not a dead end. `OcrUnsupportedError` is
  the one exception let straight through this — a real incompatibility
  should stop the whole file, not fail page by page.
- **The production build writes a *hidden* sourcemap** (`vite.config.js`,
  `sourcemap: 'hidden'` — no `sourceMappingURL` comment, so browsers never
  fetch it). It exists purely so a raw stack trace copied out of an error
  message can be mapped back to real source by whoever has the matching
  `dist` output; without on-device devtools, that's the only way a genuinely
  new failure becomes more than a stage name. `describeOcrFailure` in
  `statement.jsx` appends a few lines of `error.cause?.stack` for exactly
  this reason — resist trimming it as noise. **To map a trace, take the maps
  from that commit's deploy run**, where `deploy.yml` uploads them as a
  `sourcemaps-<sha>` artifact; they are deliberately *not* published to the
  site, since 6.4MB of maps nothing ever requests would otherwise land in
  `gh-pages` history on every merge. Rebuilding the same commit locally
  reproduces them too, which is how the ReadableStream trace was resolved.
- **A render for OCR is capped below iOS Safari's per-canvas pixel-area
  ceiling** (`MAX_CANVAS_PIXELS` in `ocr.js`) by lowering the scale for an
  unusually large page rather than leaving it fixed, since that limit fails
  silently (`toBlob` returning `null`) rather than throwing something a
  `catch` could ever report.

That sourcemap is exactly what found the real bug, on the very next report:
a stack trace of `getTextContent@…vendor-pdf…js:44:100777` mapped straight
to `pdf.mjs`'s own `for await (const value of readableStream)` — pdf.js
reading its own message-handler stream. Safari's `ReadableStream` went for
years with no `Symbol.asyncIterator` at all, which is precisely what a bare
`for await…of` needs, and precisely what "undefined is not a function" looks
like with no mention of a stream anywhere in it. **`polyfillReadableStreamAsyncIterator`
in `ocr.js` fixes this**, built on `getReader()` since that has been
supported everywhere streams have; it runs once, unconditionally, the moment
`ocr.js` loads. Its test in `ocr.test.js` deletes the native method first —
without that, a Node or modern-Safari test run would never exercise the
polyfill path at all, since the gap it patches is already closed there.

A stage name and a mapped stack trace are what turned "OCR isn't supported"
into a solvable bug, in the end — this pipeline touches libraries this app
doesn't control, running on hardware and a browser engine no CI here can
reproduce, and guessing at three different plausible causes across three
rounds got nowhere next to one real stack trace. **Don't remove the stage
wrapping or the sourcemap to tidy up "unnecessary" error handling; they're
load-bearing for anyone debugging this blind, and the next gap like this one
won't announce itself any more clearly than this one did.**

A statement is genuinely noisy once it's been through OCR — a misread digit,
a wrapped description, a swallowed decimal point — so every field in the
review table (date, description, amount, expense/refund) is editable, not
just category and the include checkbox. Date and description edits are
folded back into the row's raw values before `buildImportRows` runs, so a
correction re-enters dedupe and category suggestion properly; amount and
type are layered on afterwards instead, deliberately, because re-deriving a
sign from a retyped magnitude is a footgun `AmountField`'s comment explains.

### A statement's columns, and the check that proves the read

Getting text off the page was only half of it. The rows that came back were
badly partitioned — and the reason is that **a UK bank does not express the
direction of a transaction as a sign.** Lloyds, Halifax, Bank of Scotland,
Barclays, HSBC, NatWest and Santander all print *separate* money columns —
"Paid out"/"Paid in", "Money out"/"Money in", "Debit"/"Credit" — with the
amount unsigned in whichever one applies. So on a flattened row, the single
most important fact about a transaction is the one thing not written anywhere
on the line. The shipped parser read the last number as a balance, the one
before it as the amount, and every unsigned amount as **positive** — which
`buildImportRows` reads as a refund. A whole statement therefore imported as a
page of refunds, every row crediting a category instead of spending from it.
On a generated Lloyds-shaped statement, 2 of 14 rows came out fully correct.

There are now two readings, and they share everything downstream:

- **`parseStatementLines(lines)` — the accurate one.** It finds the table's
  header row and slices every later row on that header's own x boundaries.
  Naming the cells is `guessColumnMapping`, the *same* function the CSV path
  uses on a CSV's header row, so the vocabulary a bank might use is described
  once rather than twice. Money out and money in then land in different cells
  and direction is structural, with nothing inferred. Same PDF: 14 of 14.
- **`parseStatementText(text)` — the fallback.** Still needed, and not going
  away: a photo or a scan has no geometry at all, and some PDFs emit a whole
  row as one undifferentiated run. It infers what the other one reads.

**The running balance is the arbiter, and the honest thing to show the user.**
A statement that prints a balance is checking itself: each row's balance is the
one before it plus that row's signed amount. `scoreRunningBalance` measures
exactly that, and it is the only check available to a phone that cannot show
the PDF beside the rows. It does three jobs — it picks between the two readings
(geometry wins unless the statement's own arithmetic says it's wrong), it
settles direction for an unsigned amount column, and it tells the user in the
review step whether the read verified or merely parsed. `layout` carries that
verdict out of `csv.js`; `describeLayout` in `statement.jsx` words it. **Don't
reduce that to "rows found" — a parse that nothing checked and a parse the
document confirms are not the same claim,** and the difference is what the user
needs in order to trust an import they cannot otherwise audit.

Six things a real statement forces, none of them visible in a hand-built
fixture — every one of them found by running a generated multi-page
Lloyds-shaped PDF through the real pipeline, not by reasoning:

- **A wrap must be adjacent.** A continuation line has no date and no amounts,
  under the details column alone. That test alone is not enough: the statement
  period reprinted at the top of page two matches it exactly, and got appended
  to page one's last transaction. So a wrap must also be on the same page and
  within a few lines' spacing (`CONTINUATION_GAP_FACTOR`). Page boundaries are
  detected from y *increasing*, since baselines only ever run down a page —
  which is why `ocr.js` must concatenate each page's lines in reading order and
  nothing may re-sort them globally.
- **Money columns hold money.** Most statements let the details column overflow
  to the right, since nothing is printed beside it on most rows. Its tail lands
  in "paid out", displaces the amount, and the row reaches review with nothing
  to import. `repairMoneyColumns` sorts the words by what they are once their
  column is known.
- **Punctuation clings to a merchant's name, and means nothing.** A leader
  dot, a bullet from a symbol font, the period an abbreviated month leaves in
  the date column ("05 Jan." put a bare `.` in front of every merchant on the
  page), a separator stranded by a column boundary landing a character off.
  `tidyDescription` removes it from both ends unconditionally rather than
  chasing each cause: the causes are many, the fix is the same for all of them,
  and leading punctuation is never part of a name. It matters beyond looks — a
  description reading ". SAINSBURYS" is what gets stored as the merchant *and*
  what every comparison against a hand-typed transaction runs against.
- **The payment-type code is not part of the merchant.** `DD`, `SO`, `FPI`,
  `FPO`, `DEB`, `BGC`, `CPT`, `TFR`, `CHQ`, `INT` — Lloyds gives it a column,
  other banks put it in front of the merchant, and a narrow gap between two
  columns merges the two anyway. It is the same string on every direct debit
  you have, so leaving it in makes unrelated rows look alike and none of them
  look like what the user typed by hand. `PAYMENT_TYPE_CODE` deliberately omits
  codes that double as real merchants — `BP` is a bill payment to Lloyds and a
  petrol station to everyone else.
- **Not every row is a transaction.** "Balance brought forward" carries a date
  and a balance and nothing else, so nothing structural tells it from a real
  row; `NON_TRANSACTION_ROW` names those. Keep that list *narrow* — "TOTAL
  FITNESS" is a real gym, so a bare leading "total" can't be grounds for
  dropping a row.
- **Money columns are flush right and adjacent.** `trailingMoneyRun` only
  accepts a run of money tokens reaching the end of the line, which is what
  keeps a money-shaped reference number ("PLUMBER REF INVOICE 100.00") out of
  the amount.
- **A header carries no money.** That is the cheap guard against mistaking a
  transaction for a header: "Balance brought forward … 1,234.56" matches
  `/balance/i` as surely as the real header does.

`scripts/smoke.mjs` builds a column-laid-out PDF by hand and imports it through
the UI, because the lazy `import('../../ocr')`, pdf.js loading its worker from
the built bundle, and the column reader running against a document rather than
a fixture are exactly what unit tests cannot reach — and exactly what has
broken in production before.

### Goals are earmarks, not transfers

Contributing to a goal doesn't move money between accounts — it marks some of
what you already have as spoken for. That stops goals double-counting against
transactions, and leaves `account.balance` as the single truth about how much
money exists. `autoContributeGoals` is idempotent per pay date, because the
reset path can fire more than once as live queries settle.

### Buckets — the model, and what the old names still mean

Money is organised as **buckets**. Each period a bucket is *filled* by the income
that funds it, and what is spent comes out. The balance is
`allowance + rolloverBalance − spent`. A bucket therefore keeps filling for as
long as the app is used; nothing about it is a monthly cap.

**The storage names did not change.** The Dexie table is still `categories`, the
fill is still `allowance`, the carried balance is still `rolloverBalance`. No
schema bump, old backups import untouched, and "bucket" is vocabulary in the UI
and in the engine's new function names. Don't rename the table.

Each bucket has a **mode** (`bucketMode`, read through `getBucketMode`):

- **keep** — whatever is left carries into the next period, on top of the new
  fill. An optional **cap** (`bucketCap`) stops it growing: after the fill, the
  balance is held at the cap and the excess is *surplus*. A cap below one fill is
  ignored, and a cap means nothing in empty mode.
- **empty** — a positive balance at the end of the period is surplus, and the
  bucket starts the next period at just its fill.

**Debt always carries, in both modes.** A negative balance is never wiped by a
reset. (`rolloverCarryOverspend` used to make this optional; it is ignored now
and gone from the UI. Don't bring it back — an empty bucket that forgave
overspending would make "empty" mean "free".)

**Surplus** is either *passed on* to the bucket named by `surplusTo`, or
*released* back to unallocated money. Deliveries are applied after every bucket
in a reset has closed, inside one Dexie transaction, so a bucket that is both a
source and a target settles in a stable order.

`settleBucket` (utils, pure) is the one function that answers "what happens at
the end of this period"; `closePeriodPatch` / `deliverSurplus` in `db.js` apply
it. `projectBucketBalances` and `describeBucketOutlook` run the same rule
forward for the outlook text (time to the cap, debt clearing, runway). Don't
reimplement the rule in a view.

**Money moves.** `moveBucketMoney(fromId, toId, amount, { note, at, meta })` is
the one way to shift money between buckets, or to or from outside the buckets
(a `null` end). It is persistent — the money stays moved after the next reset,
unlike the temporary boosts and top-ups it replaced — clamped to the source's
positive balance (a move never creates debt), and refuses a cross-account pair.
A one-off income into a bucket is the same kind of deposit and carries the
`incomeEventId`, so deleting the income event reverses it.

**History.** Every fill, close, move, deposit and clear appends to
`category.history` (capped at 60, newest last) via `appendHistory`.
`describeHistoryEntry` turns an entry into words. It lives on the row so it is
sealed, exported and deleted with the bucket, rather than being another table
with its own index.

`getBucketFigures` and `describeBucketRule` give a row's numbers and its one-line
rule ("Keeps filling · stops at £500"); the Home and Buckets lists, and the
bucket page, all read those so they can't disagree.

The Wizard makes Savings-named starter buckets *keep* and the rest *empty*.

### Rollover (the carried balance underneath)

A *keep* bucket's unspent remainder becomes `rolloverBalance` at a *full* reset,
which `getEffectiveAllowance` adds to what's spendable. `allowance` is untouched
by a reset. (`temporaryBoost` survives only on rows written before buckets; no
code creates one any more.)

A category funded by several incomes resets piecemeal, so by the final reset
`spent` only holds the remainder. `cycleClearedSpend` accumulates what earlier
partial resets wiped, and `getRolloverForNextCycle` adds it back — without it,
rollover over-credits multi-income categories.

### Receipts are bytes, and never leave in a backup

Receipt photos are stored as `Uint8Array` on the transaction row — `receipt`
(full) and `receiptThumb` (list preview) — after being re-encoded through a
canvas by `receipts.js`. Never store an image as it arrived: a phone photo is
2–5 MB and storage quota is the one hard limit this app can hit.

Bytes rather than Blobs because the row cipher is synchronous and
`Blob.arrayBuffer()` is not — see the encryption section below. `receiptBlob()`
turns them back into something an `<img>` can render, and accepts the Blobs
written before v9 so old rows keep working. `hasReceipt()` checks `receiptMeta`
first, deliberately: on an encrypted database the image fields are getters, and
asking "is there a receipt?" by reading one would decrypt every image in a list.

`JSON.stringify` turns a Blob into `{}`, so `exportData()` strips the receipt
fields deliberately and reports `receiptsOmitted`. If you add another binary
field, strip it there too — a backup that looks complete and isn't is worse
than one that says what it left behind.

### Money that can't be derived, isn't drawn

`buildNetWorthHistory` trends assets from the ledger, but reports debt as a
single current figure with `debtHasHistory: false`. Finesse records what remains
on a debt goal, not when each payment landed, so a historical debt line would be
invented. Hold to this: where the data can't support a series, say so rather
than plotting a plausible-looking one.

### Budget config import — staged, never applied on import

A JSON config file redefines every category and variable for an account at once
(`budgetConfig.js` validates, `db.js` writes, `modals/budgetConfig.jsx` previews).
The one rule that shapes everything else: **an import is staged, not applied.**
Changing a budget mid-cycle corrupts that cycle's pacing and every comparison
drawn from it, so a config is validated and previewed on import, held on
`settings.stagedBudgetConfig`, and applied by `applyStagedBudgetConfig` at the
reset of the income its formulas are written against.

Four invariants worth keeping:

- **Runtime state is never written.** `RUNTIME_CATEGORY_FIELDS` names what an
  import must not touch — `spent`, `spentByIncome`, `lastReset`,
  `incomeResetAt`, `temporaryBoost`, `boostSources`, `cycleClearedSpend`. An
  `update` preserves the row's id, so a rename keeps its transaction history.
- **Variables are written before categories,** because category formulas
  dereference them. The preview evaluates against the *post-apply* variable set,
  or it would show numbers the apply step would never produce.
- **Formulas are the source of truth, not the file's numbers.** Apply
  re-evaluates against live income; a config that no longer balances is left
  staged and reported rather than written at numbers the user didn't approve.
- **Import never deletes.** A category the config omits is left untouched and
  the user is told so.
- **Apply lands at most once.** The plan and the backup are built outside the
  write transaction, so two callers arriving together — the reset path fires
  more than once as live queries settle, and a PWA can be open in two tabs —
  both planned against the same pre-apply categories and both wrote, running
  every `create` row twice. The transaction therefore *claims* the staged
  record before touching a category, aborting if it is no longer the one on
  disk; `applyStagedBudgetConfig` also chains calls per account so the loser
  doesn't pay for a plan and a full backup it can't use. Duplicate categories
  are not a cosmetic problem: `evaluateFormula` resolves `$Name` and `[Name]`
  by whichever row Dexie returns first, and every allowance total counts them
  twice.

`reconcileStagedBudgetConfig` runs at startup and clears a staged record that
has already been applied — the state the stale-write bug left behind, which
would otherwise apply a second time at the next reset. It identifies it exactly
(`undo.stagedAt`, or `undo.backup.exportedAt` for records written before that
field existed) rather than assuming both fields being set means trouble; a
config staged *after* the last apply is a genuine new import.

Both paths that reset an income apply a due config — the scheduled one and
`handleIncomeFastForward`. Getting paid early is still getting paid, and a
fast-forward writes `lastPaid`, so a config that doesn't land there never lands
at all. Everything acting on a reset goes through App's one reset queue.

Apply runs in one Dexie transaction and takes an `exportSnapshot()` backup
first. Undo is offered for one cycle (`undoExpiresAt`) — long enough to catch a
budget you didn't want, short of restoring allowances that have gone stale and
discarding rollover accrued since.

### Encryption — the middleware, and what it can't hide

Encryption is opt-in per device. When it is on, `dbCrypto.js` sits under Dexie
as a DBCore middleware and seals every row on the way down, opening it on the
way up. Nothing in `db.js` or the views knows: they handle ordinary objects
either way. A scheme that asked 2,200 lines of helpers to remember to encrypt
would be one forgotten call away from a permanent plaintext row.

Five things shape everything else here:

- **The cipher is synchronous, and has to be.** An IndexedDB transaction commits
  as soon as the microtask queue drains without a new request against it, so
  awaiting `crypto.subtle` between two IDB operations kills the transaction.
  Hence AES-GCM from `@noble/ciphers` on the row path — and hence bytes rather
  than Blobs for receipts, since `Blob.arrayBuffer()` is async too. The slow,
  memory-hard KDF (Argon2id) runs only at unlock, in `vault.js`, with no
  transaction open. **Never `await` anything in the middleware's row path.**
- **The clear set comes from the schema, not a list.** `clearFieldsFor` reads
  the primary key and indexes off the live Dexie schema, so an index added later
  can't quietly start leaking a field this file didn't know about.
- **A key is wrapped, never derived directly.** The row key comes from a random
  master, and the secret only wraps it — which is why changing a PIN is instant
  instead of rewriting the database. The same master is wrapped a second time
  under a random recovery code.
- **Migrations are resumable, not transactional.** Both directions rewrite every
  row in batches. `openRow` passes unsealed rows through untouched, so a
  half-migrated database is a working database; `sealedAt` records whether the
  pass finished and `resumeSealing` picks it up at the next unlock.
- **Binaries are sealed apart and opened late.** Receipt images are sealed one
  field at a time into `__b` and exposed as getters that decrypt on first read.
  Anything that only needs to know *whether* a receipt exists must check
  `receiptMeta`, or it will decrypt an image per row.

`blindIndex` covers the two unique indexes that have to survive — `receiptKey`
and `subscriptionRunKey`. Their raw form spells out an account, an income and a
date, so what is indexed is an HMAC of it; the raw value rides along inside the
encrypted payload as `*Plain` so turning encryption off can restore it.

**What is still readable without the key**: the primary key and the remaining
indexes — row counts, and which account and category each row belongs to. No
amount, name, note, date, tag or photo. Settings says exactly this, generated
from the live schema by `sealedFieldReport`, rather than implying encryption
hides everything. Keep that honesty if you touch this.

### The lock gate resolves before the first paint

Whether a lock stands in front of the app is answered by `lock` in
`useFinesseData` — its own unscoped query, resolved before anything renders and
`undefined` until genuinely known. App draws a bare background until then.

It cannot be derived from `settings`. That query is scoped to an account, so
until `accounts` resolves it short-circuits to `null`, which is indistinguishable
from "no PIN set" — the app painted a full dashboard, balance and all, and
swapped the lock screen in a few frames later. **Anything that decides whether
to render financial content must wait on `lockChecked`, never on `settings`.**

The query is unscoped on purpose: a PIN covers the device, not one account, so a
PIN set against any account locks the app, and the row carrying it comes back
with the answer because that is the row the entered PIN is verified against.

**A short PIN is not a key.** Ten thousand possibilities falls in seconds to
someone holding a copy of the database, whatever the KDF costs; Argon2id buys
orders of magnitude, not safety. `describeSecretStrength` says so in real units
at the moment the secret is chosen, and the enable flow will not proceed until
the recovery code has been shown and confirmed. Do not soften either.

### Formula evaluation

`evaluateFormula` substitutes `$var`, `{Income}` and `[Category]` tokens, then
hands the result to `evaluateArithmetic` — a real tokeniser and recursive-descent
parser, not a regex and `Function()`. Precedence has to be right for the chained
residual formulas (`a - b/12 - c*3.33`), and building a function from user text
is exactly what a PWA's content-security policy should be free to forbid.

`evaluateFormulaDetailed` is the same thing with a reason attached, so the config
importer can say *which* reference failed rather than only that something did.

### Derived allowances — one resolver, one writer

Two things can compute a category's allowance: a **pace** (`£5/day`, scaled to
the funding income's cycle) and an **`allowanceFormula`**. Both go through
`resolveCategoryAllowance(category, { variables, categories, incomes })`, and
exactly one effect in `App.jsx` writes what it returns. `null` means nothing
derives this allowance — a plain typed amount, or a formula whose references
don't resolve — and the stored value is left alone.

**Never add a second writer of `category.allowance`.** There used to be two
effects, one per source, each writing on its own terms. A category carrying
both had them overwrite each other in turn, and since every write re-fires the
live query that re-runs them, the allowance flipped between the two values
indefinitely — a write per flip, for as long as the app was open.

Pacing wins over a formula, because that is what the category editor already
does (it clears `allowanceFormula` when pacing is switched on). Any other order
would make opening a category and saving it change its allowance. The editor
cannot produce a category with both; the config importer could, so it now
refuses one — which of the two the user meant changes the budget, so it is
theirs to say. `buildNudges` names any rows already in that state.

Compare to the penny (`0.005`), never exactly: a pace divides through a cycle
length, and an exact test rewrites the row on float noise.

`getPacedPeriodStatus` reads the *current repeat* of a pace — what is left of
today's £5, or this week's £50 — as against `getPacedAllowanceStatus`, which
measures the whole cycle. It writes nothing. Periods tile forward from the
funding cycle's start rather than the calendar, and the stub the cycle ends on
is prorated to the days it covers; spend comes from the transaction log, because
`category.spent` is a per-cycle counter and cannot answer a question about part
of a cycle.

### Schema changes

If you change the Dexie schema, increment the version number and add a new `db.version(N).stores({...})` call. Do not modify the existing `version(1)` call. See DEV_GUIDE.md for the migration pattern. The current version is **9**.

**Think hard before adding an index.** An indexed field cannot be encrypted —
IndexedDB has to read it to sort and seek on it — so every index is a column
that stays legible to anyone holding the raw database. v9 dropped seven `name`
indexes, `*tags`, `date`, `nextDueAt`, `active`, `priority` and `incomeId`
because nothing ever queried them; they were costing a write per insert and
would have left category names, merchants and every transaction date in plain
sight. If a new index is genuinely needed, add it knowing that, and say so in
the same commit.

---

## Styling rules

**The look is "quiet".** One typeface (DM Sans, tabular numbers — `.font-display`
and `.font-mono` are aliases of it now, so nothing needs touching, but don't
reintroduce a serif or a mono). Lists are hairline `.list-row`s rather than
cards-in-cards, tabs are underlines, the sidebar is a flat rail, the mobile tab
bar is docked, labels are sentence case, and the default theme mode is `system`.
Appearance in Settings is a Light/Dark/Auto control and a row of accent swatches;
every other preference sits in the "More ways to make it yours" disclosure.
Palette ids did not change, so saved appearances still load. When a screen wants
to show *less*, reach for `<details className="card panel disclosure">` before
adding a tab.

**The design system is shared with Finesse Fit, byte for byte. Read
[DESIGN_SYSTEM.md](DESIGN_SYSTEM.md) before touching anything visual.**

These files are the *same file* in both repositories — change one and copy it to
the other in the same commit:

- `src/index.css`, everything above the `FINESSE — app-specific` marker
- `src/theme/` — `palettes.js`, `custom.js`, `appearance.js`, `useAppearance.js`
- `src/components/ui.jsx`, `AppShell.jsx`, `AppearanceSettings.jsx`
- `DESIGN_SYSTEM.md` itself

The short version:

- **Never hard-code a colour, a radius or a spacing value in a component.** Use a
  token or a `color-mix()` of one. A literal opts that call site out of eleven
  palettes, two schemes, three finishes and the high-contrast setting at once,
  and nothing will tell you — it will simply look wrong in most of the
  combinations and right in the one you were looking at. The old `--accent-mint`
  / `--accent-blue` / `--accent-purple` / `--accent-warm` are gone; the four
  accent roles are `--accent`, `--accent-2`, `--accent-3`, `--accent-4` and they
  are semantic (primary action, second series, third series, highlight).
- Use the semantic classes (`.card`, `.panel`, `.btn-primary`, `.input`, `.chip`,
  `.list-row`, `.stat`, `.empty-state`, `.toolbar-row`…) rather than Tailwind
  utilities or an inline `display: flex`.
- A `.card` inside another `.card` or a dialog becomes a flat inset section
  automatically — don't stack shadows or two sheets of glass.
- Do not add new CSS files — `index.css` is the whole stylesheet.
- Fonts: **DM Sans** only, with tabular numerals for money and columns
  (`.metric`, `.summary-value`). `.font-display` and `.font-mono` remain as
  aliases of it. Self-hosted via `@fontsource` — a Google Fonts request was a
  network call at runtime in an app that makes none, and left an offline first
  paint with no typeface.

### Appearance

Nine preferences, one object, stored on the account's settings row as
`settings.appearance` and mirrored to the single localStorage key
`finesse:appearance` so the boot script in `index.html` paints before React
loads:

`themeMode` · `palette` (+ `custom`) · `surface` · `density` · `corners` ·
`contrast` · `textScale` · `motion`

It lives on the settings row, which means **each account can look different** —
and that is the point rather than an accident of where the field fitted: a
personal and a business account one palette apart tell you which one you are in
before you have read a word.

`App.jsx` calls `useAppearance(settings?.appearance, APPEARANCE_KEY,
settingsLoaded)`, which writes the `data-*` attributes and returns the resolved
theme. `settingsLoaded` holds the paint back until the row is genuinely known, so
the boot script's first frame stands rather than being overwritten with the
defaults and corrected a frame later — the same reasoning as the lock gate.

Rows written before this existed carry a flat `themeMode`; `getSettings` reads it
as the one field it maps onto and lets `normaliseAppearance` default the rest.
The migration happens on read — the row is only written when the user changes
something.

### A category's colour is data, not design

`category.color` and `account.color` are chosen by the user and stored on the
row, so they are the one colour that legitimately comes from a record. The
swatch lists offer **token references** (`var(--accent-2)`) rather than hex, so a
category keeps its *role* in the palette and re-tints when the palette changes.
Hex values written before this still render fine.

### `.mobile-row-stack` turns a row into a column — and its children with it

The class flips a flex row to `flex-direction: column` below 700px. That also
reinterprets every child's `flex-basis`: what was a *width* in a row becomes a
*height* in a column. A `<select>` written as `flex: 1 1 220px` rendered as a
220px-tall box with 180px of nothing inside it, and three Settings cards were
carrying the same bug.

So the rule sets `flex: 0 0 auto` on every child, which is what a stacked row
wants anyway — `align-items: stretch` already gives each child the full width,
and the height should come from the content. **If you add a `.mobile-row-stack`,
size its children for the row case and let the media query handle the column.**

New code should reach for `.row`, `.split`, `.toolbar-row` and `.grid-auto`
instead; the `.mobile-*` helpers stay for the screens that predate them.

### Breakpoints

Four, each with one job: **1100px** two-column pages fold to one; **860px** the
sidebar becomes a floating bottom tab bar and dialogs become sheets; **700px**
inline content rows stack; **430px** the narrowest phone in use. 860 and 700 are
deliberately different — a filter row that stacks the moment the sidebar
disappears wastes the width a tablet still has.

### One scroll container per screen

A dialog scrolls; the overlay behind it does not, and neither does the page
behind that. `.modal-box` is capped at `min(860px, 100%)` — `100%` being the
overlay's *content* box, safe-area padding already subtracted — so it can never
overflow the overlay and the overlay never needs a scrollbar of its own.

That cap used to be `calc(100dvh - 20px)`, which ignored the safe-area insets the
overlay was carrying. On a notched iPhone the box came out 81px taller than the
space it had, the overlay scrolled to make up the difference, and a flex
container drops its bottom padding in the overflow it scrolls — so the footer of
a tall modal sat below the fold with nothing left to scroll to reach it.

The dialog's actions now live in `Modal`'s `footer` prop, outside the scrolling
body entirely, which removes the problem rather than sizing around it. A footer
outside the body is also outside the `<form>`, so `footer` may be a function and
is handed the form's id for `type="submit" form={formId}`.

Two rules still follow:

- **A list that scrolls inside something else gets `.scroll-region`,** which
  releases its `max-height` below 860px. A scroll box inside a scroll box on a
  phone swallows the gesture and hides everything after it.
- **Every overlay calls `useScrollLock`.** `overflow: hidden` on the body is not
  enough on iOS; the page is pinned with `position: fixed` at its current offset
  and restored on release. The count is shared, because these nest — a receipt
  viewer opened from inside the transaction modal must not hand the page back
  when it alone closes.

### Popovers positioned by script must be portalled

Under the Glass finish a card carries a `backdrop-filter`, and an element with
one becomes the containing block for `position: fixed` descendants. A popover
positioned against the viewport from inside a card would anchor to the card
instead — silently, and only under that one setting. Render it through `Portal`
from `ui.jsx`.

---

## Navigation — six entries, and the aliases behind them

The six are **Home, Buckets, Activity, Insights, Goals, Settings.** Income is a
tab of Buckets (`VIEW_ALIASES.income`), Accounts a tab of Settings
(`VIEW_ALIASES.accounts`), and a bucket's own page (`categoryDetail`) is
highlighted under Buckets in the nav.

`NAV` in `App.jsx` is six items. Three of them are consolidated pages that render
their old siblings as tabs, and each keeps a `viewTabs[pageId]` entry in App
saying which tab is showing.

The old page ids did not go away, because they are the vocabulary the rest of
the app navigates in — `buildNudges` returns `view: 'subscriptions'`, the goto
keys are muscle memory, and a nudge should land on the tab that answers it.
`VIEW_ALIASES` maps each old id onto a `[page, tab]` pair, and `navigate()`
resolves through it. **Call `navigate(id)`, never `setView(id)`,** or an alias
will land on the right page and the wrong tab.

### Adding a new view

1. Create `src/views/MyView.jsx` — accept data as props, emit mutations via callbacks
2. Add an entry to the `NAV` array in `App.jsx`, and to the view list in
   `scripts/smoke.mjs` so it is actually exercised
3. Add the query to `hooks/useFinesseData.js` if new data is needed, and pass it down from `App.jsx`
4. Add a `{view === 'myview' && <MyView ... />}` render branch in `App.jsx`

### Adding a tab to a consolidated page

1. Add `{ id, label, Icon }` to that page's `TABS`, and a panel branch beside the others
2. If the tab was previously reachable by another name, add a `VIEW_ALIASES` entry
   so old navigation targets still land on it
3. Add it to `TAB_TARGETS` so the command palette can still find it by its own name
4. Add it to `PAGE_OF` and the tab sweep in `scripts/smoke.mjs`

Tab bars come from `Tabs` in `components/ui.jsx` — never hand-rolled, so the
five of them can't drift apart. Its styling is `.tab-bar` / `.tab-pill` in the
shared half of `index.css`; the strip sizes to its labels on a desktop and
stretches on a phone, where the icons are dropped so four tabs fit an iPhone SE
without the bar scrolling.

Settings is a consolidated page too, with five tabs. Backup, storage durability
and a full reset sit under **Data** together — they are the three things that
decide whether the data survives, and having them eight screens below the colour
picker was the old single-column layout's real problem.

---

## Adding a new modal

1. Add the modal component to the matching file in `src/components/modals/` as a named export (or a new file if it's a new domain)
2. Re-export it from `src/components/modals/index.js`
3. Add a new string value to the `modal` state in `App.jsx` (e.g. `'myModal'`)
4. Add `{modal === 'myModal' && <MyModal ... />}` at the bottom of `App.jsx`'s JSX
5. Open it with `setModal('myModal')` from a button or callback

Shared pieces (`IncomeAllocationEditor`, `FormulaInput`, `ColourPicker`, `PALETTE`, `FrequencyFields`) live in `modals/shared.jsx` — reuse them rather than rebuilding.

`Modal` from `components/ui.jsx` handles the overlay, the focus trap, Escape, the
scroll lock and dismissal — none of that is written per modal.

**Actions go in the `footer` prop, not at the end of the children.** The footer
sits outside the scrolling body, which is what keeps Save reachable on a form
long enough to scroll — and therefore outside the `<form>`, so `footer` may be a
function and is handed the form's id:

```jsx
<Modal title="Add expense" onClose={onClose} footer={({ formId }) => (
  <>
    <span className="spacer" />
    <button className="btn-secondary" type="button" onClick={onClose}>Cancel</button>
    <button className="btn-primary" type="submit" form={formId}>Save</button>
  </>
)}>
```

The five action rows that can't move — a branch of a form that has two, a wizard
step — use `.form-actions` instead, which is the same shape in the flow.

---

## Adding a new expense category field

Categories currently have: `id`, `name`, `allowance`, `spent`, `color`.

To add a field (e.g. `icon`):

1. Add it to the `addCategory` call shape in `db.js` (no schema change needed for new fields in Dexie — it stores arbitrary objects)
2. Update the category form in `Settings.jsx`
3. Update anywhere the field is rendered

---

## Budget reset — do not break this

The auto-reset logic in `App.jsx`'s `useEffect` is load-time only. It checks whether the effective reset date has passed since `lastReset` and fires `resetBudget()` if so. The three states are:

- **Normal**: resets on `payDayOfMonth` each month
- **Fast-forward**: user got paid early → `handleFastForward` resets immediately and sets `lastReset` to the early date
- **Hold**: `holdActive: true` → the `useEffect` skips the check entirely until the user untogles it

When modifying this logic, preserve the `holdActive` early-exit and the `fastForwardDate` priority over the scheduled date.

---

## Testing

```bash
npm test          # Vitest: pure utils + db helpers (fake-indexeddb)
npm run lint
npm run build
npm run preview   # then, in another shell:
npm run smoke     # real-browser walkthrough of the core flow
```

`categories.spent` is a counter, so anything touching transactions or resets
must keep it in step with the transaction log — `db.test.js` covers those
invariants and new mutations belong there too. `recalculateSpendCounters()`
rebuilds the counters from the log if they ever drift.

`encryption.test.js` proves sealing by opening a *second* Dexie connection to
the same database with no middleware installed, and asserting on what is
actually stored. Assertions made through the app's own reads would pass just as
happily if `seal` were the identity function — if you add a case here, check it
the raw way. Its `FAST` Argon2 parameters exist so the suite stays runnable;
the algorithm under test is unchanged.

`theme.test.js` covers the appearance model — normalisation, the legacy
`themeMode` migration, what `applyAppearance` writes and (just as importantly)
what it *clears*, and the OKLCH ramps. What a unit test cannot cover is whether
the attributes it writes are *answered* by a stylesheet: a palette whose CSS
block was never written, or a finish whose tokens nothing reads, passes every
unit test and paints exactly the same page. That is what the appearance step in
`scripts/smoke.mjs` is for — it drives a real browser and asserts the painted
`--accent`, the painted `--bg` and a real card's `box-shadow` actually change,
and that the choice survives a reload.

Card titles render as tracked small-caps, so `innerText` hands them back
upper-cased. The smoke test compares through `shows()` (case-insensitive) rather
than writing "STORAGE" into an assertion — otherwise a styling change and a
missing card look identical.

`npm run lint` is clean — keep it that way. `setState` inside an effect is the
error you're most likely to hit; the fix is almost always to derive the value
during render instead. The two allocation effects in `modals/category.jsx` are
the one justified exception (the allowance and its funding split depend on each
other, so the circle can't close in a single render) and carry a comment saying
so.

---

## What not to do

- **Don't add a backend.** Data stays in IndexedDB.
- **Don't add React Router.** Navigation is a single `view` state string in `App.jsx`.
- **Don't put app data in localStorage.** Dexie/IndexedDB is the storage layer
  for everything the user owns — including UI state that should survive an
  export/import, such as dismissed nudges. The single exception is
  `finesse.activeAccountId`, which records which account was last open and is
  meaningless on another device.
- **Don't add global state management** (Redux, Zustand, Context). `useLiveQuery` in `App.jsx` + prop drilling is sufficient and explicit.
- **Don't install a component library** (shadcn, MUI, etc.). The glass design system is hand-rolled and should stay that way.
- **Don't rename `db.js` or `utils.js`** — they're imported widely.
- **Don't `await` in the `dbCrypto.js` row path.** It runs inside IndexedDB
  transactions, which commit the moment you hand control back.
- **Don't add a way to recover data without the secret or the recovery code.**
  There isn't one, and any hint otherwise in the UI is a lie the user will act on.
- **Don't put business logic in views.** Views render and emit events. Logic goes in `utils.js` (pure) or `db.js` (DB operations) or `App.jsx` (orchestration).
- **Don't let the two repositories' shared files drift.** `src/theme/`,
  `src/components/ui.jsx`, `AppShell.jsx`, `AppearanceSettings.jsx`,
  `DESIGN_SYSTEM.md` and everything in `index.css` above the app-specific marker
  are the same file in Finesse Fit. Change one, copy it across in the same commit.
- **Don't hard-code a colour, a radius or a spacing value.** See "Styling rules".
- **Don't position a popover with `position: fixed` inside a card.** Under the
  Glass finish it will anchor to the card. Use `Portal` from `ui.jsx`.
- **Don't fetch a font from a CDN.** They're self-hosted via `@fontsource`; a
  webfont request is a network call at runtime in an app that makes none.

---

## Common tasks

### Add a new transaction field (e.g. receipt image)

1. Accept the new field in `AddTransactionModal` in `components/modals/transaction.jsx`
2. Pass it through to `onAdd(...)` → `addTransaction(tx)` in `db.js` — Dexie will persist any extra fields automatically
3. Render it in `Transactions.jsx`

### Change the currency

Find `fmt()` and `fmtShort()` in `utils.js`. Change the `currency` option in `Intl.NumberFormat` and update the `£` prefix in `fmtShort`.

### Import a bank statement

`csv.js` is pure and self-contained: parsing, delimiter detection, amount and
date reading, column mapping, duplicate detection (same-day and date-tolerant)
and reconciliation. A photo, screenshot or PDF goes through `ocr.js` first
(pdf.js text layer, or Tesseract OCR — see "Statement OCR" above). Where the
PDF offers positioned text, `parseStatementLines` reads its real columns;
otherwise `parseStatementText` reads it line by line. Either way the result is
the exact same `{ rows, mapping }` shape a CSV produces, plus a `layout` saying
which reading was used and whether the statement's own running balance
confirms it. The modal (`modals/statement.jsx`) owns the flow —
file → (column mapping, CSV only) → review — and injects
`suggestCategoryForNote` as a closure, so `csv.js` never reaches for rules or
history itself.

Two invariants worth keeping: nothing is written until the review step is
confirmed, and `summariseRows().importable` must always equal
`toTransactionPayload().length` — the button promises what will actually be
written, not what is merely ticked.

### Add a new chart to Forecasting

Import from `recharts` and add to `Forecasting.jsx` — inside the `tab === 'outlook' | 'budget' | 'history'` branch it belongs to. Put any new data-crunching logic in `utils.js` as a pure function, accepting `transactions` and/or `categories` and `settings` as arguments.

### Inspect the database in browser

Open DevTools → Application → IndexedDB → FinanceApp. All five tables are visible and editable there. Useful for debugging.

---

## Export / import format

```json
{
  "version": 1,
  "exportedAt": "<ISO string>",
  "settings": [...],
  "categories": [...],
  "transactions": [...],
  "wishlist": [...],
  "wishlistCategories": [...]
}
```

`id` fields are stripped on import so Dexie assigns fresh IDs. If you add a new table to the export, update both `exportData()` and `importData()` in `db.js`, and bump `version` in the export payload (not the Dexie schema version).
# CSV Bank Statement Import

Parses a bank statement export and books each row against the right envelope,
in the right direction, without duplicating anything on a re-import.

> **Status: domain layer only.** The parser, the importer and their tests are in
> place and covered; there is no user-facing entry point yet. An in-app import
> screen is the next piece of work. There is deliberately no CLI — see
> [No CLI](#no-cli).

## What it does

- **Reads the sign, and respects it.** A statement holds money going both ways.
  A debit becomes spending; a credit becomes income or a refund (see
  [Direction](#direction)). Nothing is flattened to "spending" on the way in.
- **Deduplicates** on a content hash of date + amount + payee, so importing the
  same statement twice imports nothing the second time.
- **Maps rows to envelopes** by keyword against the description and payee.
- **Writes through the oplog**, so imported rows sync to every device like any
  other transaction.
- **Reports per row.** A row it cannot place is returned as an error with a
  reason, never guessed at and never silently dropped.

## Direction

This is the part worth understanding before you import anything.

Banks disagree about which sign means money leaving the account, and guessing
wrong inverts an entire statement, so the convention is explicit:

| `amountConvention`            | A purchase looks like | A salary looks like |
| ----------------------------- | --------------------- | ------------------- |
| `debits-negative` _(default)_ | `-125.50`             | `30000.00`          |
| `debits-positive`             | `125.50`              | `-30000.00`         |

Each row is then normalised to "money out" and placed using the three kinds
[`moneyDirection`](../src/domain/transactions/moneyDirection.ts) already defines:

| Row                                      | Goes to                     | Stored as | Kind     |
| ---------------------------------------- | --------------------------- | --------- | -------- |
| Money **out**                            | matched or default envelope | positive  | `spend`  |
| Money **in**, matching a keyword mapping | that spending envelope      | negative  | `refund` |
| Money **in**, matching nothing           | `incomeEnvelopeId`          | positive  | `income` |

Why credits split two ways: a refunded purchase belongs against the budget it
came out of, where it nets that envelope's spending down. A salary does not
belong against any budget, so it goes to the income envelope, which no "spent"
total ever counts.

A credit that matches no keyword when no `incomeEnvelopeId` was given is
returned as a per-row error. It is never booked as spending — that was the
defect this design replaced, and it inflated spending by the value of every
deposit on the statement.

## Input

```ts
const result = await new ImportCSVUseCase(db, audit, {
  householdId,
  envelopeId: defaultSpendingEnvelopeId, // uncategorised spending lands here
  incomeEnvelopeId, // optional; required only if the statement has credits
  amountConvention: 'debits-negative', // optional; this is the default
  keywordMapping: { 'pick n pay': groceriesEnvelopeId, shell: fuelEnvelopeId },
  rows, // from parseCSV
}).execute();
```

`result.data` reports `imported`, `skipped` (duplicates), `income`, `refunds`
and an `errors` array of `{ row, reason }`.

Every envelope named — default, mapped, or income — must exist in the household
and must not be archived or deleted. The import is refused as a whole if one is
not usable, rather than part-importing into an envelope the app no longer shows.

## Supported formats

### Dates

`YYYY-MM-DD`, `DD/MM/YYYY`, `MM/DD/YYYY`, auto-detected by default.

Auto-detection can only resolve `05/09/2026` by convention, and it reads it as
**MM/DD** — so pass `dateFormat: 'DD/MM/YYYY'` for a South African statement.
An explicit format is honoured for every day of the month; only auto-detection
uses the day > 12 test to disambiguate.

Impossible dates (`2026-02-30`, `2026-13-40`, a 29 February in a common year)
are rejected as row errors rather than stored as written.

### Amounts

Currency symbols (`R`, `$`, `£`, `€`, `¥`, `₹`) are stripped. Decimal and
thousands separators are auto-detected, so both `1,234.56` and `1 234,56` parse.
An explicitly passed `decimalSeparator` or `thousandsSeparator` is never
overridden by detection. When you pass one and leave the other on `auto`, the
other is taken as its complement — a comma decimal implies period grouping, and
a period decimal implies comma grouping. So `1.234` with
`decimalSeparator: ','` is R1,234.00, not R1.23.

An amount with a leading `+` (`+12.50`) is read as written; the sign is not
part of the number.

An amount with trailing text (`12.50oops`) is a row error. It used to parse as
R1,250.00 — `parseFloat` kept the leading digits, and the trailing text also
defeated decimal detection.

The sign is read wherever the bank puts it:

| Written        | Reads as |
| -------------- | -------- |
| `-R 1 234,56`  | −123456  |
| `R -1 234,56`  | −123456  |
| `1 234,56-`    | −123456  |
| `(R 1 234,56)` | −123456  |

**Quote any field containing a decimal comma.** `1 234,56` unquoted is two CSV
fields, not one — and it is not reliably rejected. With a three-column header
the extra field still satisfies the minimum-column check, so `1 234,56` is read
as `1 234`: R1,234.00 imported in place of R1,234.56, with no error raised.

```csv
Date,Description,Amount
2026-09-15,Pick n Pay,"1 234,56"
2026-09-16,Shell,"R 850,00"
```

### Records

A newline inside a quoted field is part of that field, so a multi-line
description survives intact. Blank lines are skipped, and reported line numbers
refer to the original file, counting the lines a quoted field spans. `CRLF`
endings are handled.

A quote that is opened and never closed rejects the whole file. It used to be
flushed like any other record, which absorbed every following line into the open
field: a file of twenty transactions returned one row, reported success, and
lost the other nineteen inside its payee.

### Columns

`date`, `description` and `amount` are required; `payee` is optional and
improves deduplication. Header matching is case-insensitive, and
`columnMapping` renames them for statements that use their own headings:

```ts
parseCSV(csv, {
  columnMapping: { date: 'Transaction Date', description: 'Narrative', amount: 'Debit' },
});
```

## Deduplication

The hash covers date + amount + payee (falling back to description when there is
no payee), and is stored on `transactions.transaction_hash`
(local migration `0017_transaction_hash`, server migration `0020`).

Two consequences worth knowing:

- Re-importing a statement is safe: matching rows are counted in `skipped`.
- Two genuinely identical transactions on the same day — same amount, same payee
  — are indistinguishable by this hash. Both import the first time, and both are
  skipped on a re-import, so a re-import never changes the totals.

The index is not unique, so two imports of one statement running at the same
time could both pass the duplicate check and insert. In practice imports are
sequential; the in-app screen should keep them that way.

## No CLI

An earlier revision shipped `scripts/import-csv.ts`. It was removed rather than
fixed: the domain layer imports `expo-crypto`, which pulls in React Native, so
the script could not load under plain Node at all — `--help` failed before
reaching `main()`. It also opened its own `./accountingv2.db`, not the app's
database, so even a loadable version would have imported into a file the app
never reads. An in-app screen is the entry point that makes sense.

## Architecture

| Layer     | File                                                                    |
| --------- | ----------------------------------------------------------------------- |
| Parse     | [`parseCSV.ts`](../src/domain/transactions/parseCSV.ts)                 |
| Hash      | [`transactionHash.ts`](../src/domain/transactions/transactionHash.ts)   |
| Import    | [`ImportCSVUseCase.ts`](../src/domain/transactions/ImportCSVUseCase.ts) |
| Direction | [`moneyDirection.ts`](../src/domain/transactions/moneyDirection.ts)     |

Writes go through `resolveSyncedRepo`, so each imported row is appended to the
oplog and syncs like any other transaction. Audit entries are written with
`source: 'csv_import'`, best-effort: an audit failure never loses the row.

## Testing

```bash
npx jest --selectProjects app  -t "ImportCSV"          # importer, incl. direction
npx jest --selectProjects app  -t "parseCSV"           # parser
npx jest --selectProjects realsql -t "0017_transaction_hash"  # applied schema
```

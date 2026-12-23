# Affected-records report

Several bugs in payments, store orders, recurring invoices, input tax credit, journals, bank reconciliation and cross-business references are now fixed. The fixes stop new damage; they do not touch records already stored. This command lists those records.

**It only reads.** Each database is read in one `READ ONLY` transaction, so PostgreSQL itself refuses a write. There is no repair option: deciding what really happened (was the money received twice, or recorded twice?) needs a person.

## Run it

```bash
# Docker Compose: every organisation, 20 records per check
docker compose --env-file .env.prod -f docker-compose.prod.yml exec api node packages/api/dist/bin/affected-records.js

# Every record, for a spreadsheet
docker compose --env-file .env.prod -f docker-compose.prod.yml exec -T api node packages/api/dist/bin/affected-records.js --csv > affected.csv

# From a checkout
pnpm --filter @hisaabo/api affected-records
```

| Option | Meaning |
|---|---|
| `--tenant <id\|slug>` | One organisation (multi-tenant installs) |
| `--business <id>` | One business |
| `--limit <n>` | Records shown per check, default 20. Counts are always complete |
| `--csv` | Every record as CSV on stdout |
| `--timeout <seconds>` | Limit per query, default 120 |

It exits with 1 and prints `INCOMPLETE REPORT` if a database or a check could not be read. Do not treat that run as clean. Organisations are read one at a time on one connection each; on a large install, run it at a quiet hour or against a restored backup.

The output has ids, document numbers, item names, account ids and amounts, and organisation slugs in the text form. It has no customer or supplier names, phone numbers or addresses. Treat it as confidential all the same.

## Read it

- **Certain**: the stored records contradict each other. For example, a deleted payment that still counts towards an invoice.
- **Needs a look**: the pattern the bug left, which ordinary use can also produce. Each check says what the innocent cause is.

One mistake often shows in several checks. A payment edited after deletion appears under the payment, its invoice and perhaps an overpaid invoice: fix the cause first and run the report again.

Keep a backup before correcting anything, and correct through the app where you can, so that balances and stock follow.

## What it cannot show

- **Stock.** Hisaabo keeps no opening stock to recompute from, so a wrong quantity cannot be proven. The report names the store orders that may have returned stock twice and the quantities; count those items.
- **Withdrawals moved by an expense edit** when the expense does not name an account.
- **Doubly returned stock without an audit-log entry** for the invoice's cancellation.
- **Data that was read, exported or joined across organisations.** Reading leaves no trace in these tables. See [security-cross-tenant-audit.md](security-cross-tenant-audit.md).

The checks are in `packages/api/src/lib/affected-records.ts`.

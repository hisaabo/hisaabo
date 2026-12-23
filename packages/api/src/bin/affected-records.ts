#!/usr/bin/env tsx
/**
 * affected-records: lists records left behind by data bugs that are now fixed.
 * Read-only: it changes nothing, in any database (docs/affected-records-report.md).
 *
 * USAGE:
 *   pnpm --filter @hisaabo/api affected-records [options]
 *   docker compose exec api node packages/api/dist/bin/affected-records.js [options]
 */
import { config } from "dotenv";
config({ path: "../../.env", quiet: true });

import { parseArgs } from "node:util";
import { asc, isNotNull } from "drizzle-orm";
import { controlDb, tenants, withDedicatedTenantDb } from "@hisaabo/db";
import { errorMessage, findAffectedRecords, type CheckResult } from "../lib/affected-records.js";

const HELP = `affected-records: list records left behind by data bugs that are now fixed (read-only)

  --tenant <id|slug>   only this organisation (multi-tenant installs)
  --business <id>      only this business
  --limit <n>          records shown per check, default 20 (counts are always complete)
  --csv                every record as CSV, for a spreadsheet; problems go to stderr
  --timeout <seconds>  limit per query, default 120
  --help

Exit codes: 0 the report is complete, 1 a database or check could not be read, 2 usage.`;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

class UsageError extends Error {}

function positiveInt(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d{0,6}$/.test(value)) throw new UsageError(`--${name} needs a whole number above 0`);
  return Number(value);
}

function readArgs() {
  try {
    return parseArgs({
      options: {
        tenant: { type: "string" }, business: { type: "string" }, limit: { type: "string" },
        timeout: { type: "string" }, csv: { type: "boolean" }, help: { type: "boolean", short: "h" },
      },
    }).values;
  } catch (err) {
    throw new UsageError(errorMessage(err));
  }
}

/** Quoted; a leading = + - @ is defused so a document number cannot act as a spreadsheet formula. */
function csvCell(value: string | null): string {
  const text = value ?? "";
  return `"${(/^[=+\-@\t\r]/.test(text) ? `'${text}` : text).replaceAll('"', '""')}"`;
}

async function listDatabases(tenant: string | undefined): Promise<Array<{ id: string; label: string }>> {
  if (process.env.MULTI_TENANT !== "true") {
    if (tenant) throw new UsageError("--tenant is for multi-tenant installs; use --business");
    return [{ id: "self-hosted", label: "this server" }];
  }
  // Suspended and deleted organisations are included: their data may still matter.
  const rows = await controlDb.select({ id: tenants.id, slug: tenants.slug, status: tenants.status })
    .from(tenants).where(isNotNull(tenants.dbName)).orderBy(asc(tenants.slug));
  const wanted = tenant ? rows.filter((r) => r.id === tenant || r.slug === tenant) : rows;
  if (tenant && wanted.length === 0) throw new UsageError(`No organisation "${tenant}" with a database`);
  return wanted.map((r) => ({ id: r.id, label: `${r.slug} (${r.id}${r.status === "active" ? "" : `, ${r.status}`})` }));
}

function printText(label: string, results: CheckResult[]): void {
  const found = results.filter((r) => r.total > 0);
  console.log(`\n== ${label}: ${found.length === 0 ? "nothing found" : `${found.length} of ${results.length} checks found records`}`);
  for (const confidence of ["certain", "review"] as const) {
    for (const r of found.filter((f) => f.confidence === confidence)) {
      console.log(`\n[${confidence === "certain" ? "CERTAIN" : "NEEDS A LOOK"}] ${r.title}: ${r.total}   (${r.id})`);
      console.log(`  ${r.note}`);
      let business = "";
      for (const rec of r.records) {
        if (rec.businessId !== business) console.log(`  business ${(business = rec.businessId)}`);
        console.log(`    ${rec.recordType} ${rec.recordNo ? `${rec.recordNo} ` : ""}${rec.recordId}: ${rec.detail}`);
      }
      if (r.total > r.records.length) console.log(`    ... and ${r.total - r.records.length} more (raise --limit or use --csv)`);
    }
  }
}

async function main(): Promise<number> {
  const args = readArgs();
  if (args.help) {
    console.log(HELP);
    return 0;
  }
  if (args.business && !UUID.test(args.business)) throw new UsageError("--business needs a business id");
  const limit = positiveInt(args.limit, "limit") ?? 20;
  const statementTimeoutSeconds = positiveInt(args.timeout, "timeout");
  const databases = await listDatabases(args.tenant);

  if (args.csv) console.log("organisation,business_id,confidence,check,record_type,record_no,record_id,detail");
  const problems: string[] = [];
  const totals = { certain: 0, review: 0 };
  // One at a time, each on its own single connection, so live requests keep theirs.
  for (const { id, label } of databases) {
    try {
      const results = await withDedicatedTenantDb(id, (db) => findAffectedRecords(db, {
        businessId: args.business, limit: args.csv ? undefined : limit, statementTimeoutSeconds,
      }));
      for (const r of results) {
        totals[r.confidence] += r.total;
        if (r.error) problems.push(`${label}: check ${r.id} did not run: ${r.error}`);
      }
      if (args.csv) {
        for (const r of results) {
          for (const rec of r.records) {
            console.log([id, rec.businessId, r.confidence, r.id, rec.recordType, rec.recordNo, rec.recordId, rec.detail].map(csvCell).join(","));
          }
        }
      } else {
        printText(label, results);
      }
    } catch (err) {
      problems.push(`${label}: could not be read: ${errorMessage(err)}`);
    }
  }

  if (!args.csv) {
    console.log(`\n${databases.length - problems.filter((p) => p.includes(": could not be read: ")).length} of ${databases.length} databases read. ` +
      `Certain: ${totals.certain}. Needs a look: ${totals.review}. Nothing was changed.`);
  }
  if (problems.length > 0) {
    console.error(`\nINCOMPLETE REPORT:\n${problems.map((p) => `  ${p}`).join("\n")}`);
    return 1;
  }
  return 0;
}

main()
  .catch((err) => {
    console.error(err instanceof UsageError ? `${err.message}\n\n${HELP}` : `Failed: ${errorMessage(err)}`);
    return err instanceof UsageError ? 2 : 1;
  })
  // Exit only once stdout is flushed: a long CSV may still be going down a pipe.
  .then((code) => process.stdout.write("", () => process.exit(code)));

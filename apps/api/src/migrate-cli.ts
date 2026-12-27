/**
 * Phase 3 migration CLI.
 *
 * Usage:
 *   node apps/api/dist/migrate-cli.js <export.json> --dry-run
 *   DATABASE_URL=postgres://... MIGRATION_OWNER_ID=<uuid> \
 *     node apps/api/dist/migrate-cli.js <export.json>
 *   DATABASE_URL=... MIGRATION_OWNER_ID=<uuid> \
 *     node apps/api/dist/migrate-cli.js <export.json> --verify
 *     (read-only parity check of target vs export; exit 1 on mismatch)
 *
 * - --dry-run prints the transform report only; no database is touched.
 * - Load mode requires DATABASE_URL and MIGRATION_OWNER_ID (uuid of the
 *   already-created owner user row in the target database).
 * - The export file may contain personal data: keep it outside the repo and
 *   never commit it. Provider keys are never imported (needs-reentry only).
 */
import { readFileSync } from "node:fs";
import pg from "pg";
import {
  fetchTargetSnapshot, loadTargetRows, transformExport, verifyMigration,
  type SourceExport,
} from "@sca/db";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const verify = args.includes("--verify");
  const file = args.find((a) => !a.startsWith("--"));
  if (!file) {
    console.error("usage: migrate-cli <export.json> [--dry-run]");
    process.exit(2);
  }
  const source = JSON.parse(readFileSync(file, "utf8")) as SourceExport;
  const { rows, report } = transformExport(source);
  console.log(JSON.stringify({ dryRun, report }, null, 2));
  if (dryRun) return;

  const databaseUrl = process.env.DATABASE_URL;
  const ownerId = process.env.MIGRATION_OWNER_ID;
  if (!databaseUrl) throw new Error("DATABASE_URL is required for load mode");
  if (!ownerId || !UUID_RE.test(ownerId)) {
    throw new Error("MIGRATION_OWNER_ID must be the target owner user uuid");
  }
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  const exec = async (text: string, params?: unknown[]) => {
    const r = await client.query(text, params as unknown[]);
    return { rows: r.rows as Record<string, unknown>[] };
  };
  try {
    if (verify) {
      const result = verifyMigration(rows, await fetchTargetSnapshot(exec, ownerId));
      console.log(JSON.stringify({ verify: result }, null, 2));
      if (!result.ok) process.exitCode = 1;
      return;
    }
    await loadTargetRows(
      exec,
      ownerId,
      rows,
    );
    console.log("migration load committed (idempotent; safe to re-run)");
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : "migration failed");
  process.exit(1);
});

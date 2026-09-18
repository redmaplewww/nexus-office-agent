import { createHash } from "node:crypto";
import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { MigrationDatabase } from "@/src/platform/database/executor";

export type MigrationResult = { version: string; status: "applied" | "skipped"; checksum: string };
export type MigrationOptions = { throughVersion?: string };
export type MigrationRollbackResult = { version: string; status: "rolled_back"; checksum: string };

function migrationBody(sql: string, version: string): string {
  const normalized = sql.trim();
  if (!/^BEGIN;\s*/i.test(normalized)) return normalized;
  if (!/\s*COMMIT;$/i.test(normalized)) throw new Error(`MIGRATION_TRANSACTION_BOUNDARY_INVALID:${version}`);
  return normalized.replace(/^BEGIN;\s*/i, "").replace(/\s*COMMIT;$/i, "").trim();
}

/**
 * 迁移文件的校验和：**对换行风格不敏感**。
 *
 * 为什么必须这样：校验和是"这份迁移到底改过没有"的唯一凭据，而它算的是**文件字节**。
 * 同一个文件在 LF 检出与 CRLF 检出下字节不同，于是 Windows 上 `git checkout` 一次就会让
 * 已应用的迁移变成 `MIGRATION_CHECKSUM_MISMATCH`——看起来像"有人偷偷改了历史迁移"，
 * 实际只是换行风格。更糟的是，被逼急的人会去重写 `schema_migrations` 的校验和，
 * 那才真的把"历史不可篡改"这条保证毁掉。
 *
 * 做法（两层都做）：
 * 1. `canonical` = LF 归一化后的哈希，**新收据一律记这个口径**，从此不再累积分歧；
 * 2. `accepted` = 这份内容的三种换行形态（LF / CRLF / 原样）各自哈希 —— 历史收据无论是
 *    哪次检出记下的都能对上，比对通过后就地升级成 `canonical`（一次性，之后只有一种口径）。
 *
 * 归一化**不会**放过真正的篡改：内容改了，三种形态全都对不上；而"三种形态"描述的是同一份内容。
 */
function migrationChecksum(sql: string): { canonical: string; accepted: Set<string> } {
  const sha = (value: string) => createHash("sha256").update(value).digest("hex");
  const lf = sql.replace(/\r\n/g, "\n");
  const canonical = sha(lf);
  // 原样形态覆盖"只有 \r"或混用换行的历史检出；CRLF 形态覆盖"从 LF 内容按 Windows 检出"的收据。
  return { canonical, accepted: new Set([canonical, sha(lf.replace(/\n/g, "\r\n")), sha(sql)]) };
}

export async function runMigrations(database: MigrationDatabase, directory: string, options: MigrationOptions = {}): Promise<MigrationResult[]> {
  await database.query(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now(), checksum text NOT NULL)",
  );
  const files = (await readdir(directory)).filter((file) => file.endsWith(".sql")).sort();
  const selectedFiles = options.throughVersion
    ? files.filter((file) => file.replace(/\.sql$/, "") <= options.throughVersion!)
    : files;
  if (options.throughVersion && !files.some((file) => file.replace(/\.sql$/, "") === options.throughVersion)) {
    throw new Error(`MIGRATION_TARGET_NOT_FOUND:${options.throughVersion}`);
  }
  return database.transaction(async (executor) => {
    await executor.query("SELECT pg_advisory_xact_lock(hashtext('nexus-office-schema-migrations'))");
    const results: MigrationResult[] = [];
    for (const file of selectedFiles) {
      const sql = await readFile(path.join(directory, file), "utf8");
      const { canonical: checksum, accepted } = migrationChecksum(sql);
      const version = file.replace(/\.sql$/, "");
      const existing = await executor.query<{ checksum: string }>(
        "SELECT checksum FROM schema_migrations WHERE version = $1",
        [version],
      );
      if (existing.length > 0) {
        const recorded = existing[0].checksum;
        if (!accepted.has(recorded)) throw new Error(`MIGRATION_CHECKSUM_MISMATCH:${version}`);
        // 历史收据（按某次检出的换行形态记录）在通过比对后就地升级成归一化口径，只做一次。
        if (recorded !== checksum) await executor.query("UPDATE schema_migrations SET checksum = $2 WHERE version = $1", [version, checksum]);
        results.push({ version, status: "skipped", checksum });
        continue;
      }
      await executor.query(migrationBody(sql, version));
      await executor.query("INSERT INTO schema_migrations(version, checksum) VALUES ($1, $2)", [version, checksum]);
      results.push({ version, status: "applied", checksum });
    }
    return results;
  });
}

/**
 * Roll back one migration only in a disposable/controlled environment.
 * Production upgrades use expand/contract and must not destroy recorded data;
 * the explicit down file exists to prove rollback/forward compatibility in a
 * fresh database and is therefore guarded to the latest applied version.
 */
export async function rollbackMigration(database: MigrationDatabase, directory: string, version: string): Promise<MigrationRollbackResult> {
  const upPath = path.join(directory, `${version}.sql`);
  const downPath = path.join(directory, "down", `${version}.sql`);
  await access(upPath);
  await access(downPath);
  const upSql = await readFile(upPath, "utf8");
  const downSql = await readFile(downPath, "utf8");
  const { canonical: checksum, accepted } = migrationChecksum(upSql);
  return database.transaction(async (executor) => {
    await executor.query("SELECT pg_advisory_xact_lock(hashtext('nexus-office-schema-migrations'))");
    const applied = await executor.query<{ version: string; checksum: string }>(
      "SELECT version,checksum FROM schema_migrations ORDER BY version DESC LIMIT 1",
    );
    if (applied[0]?.version !== version) throw new Error(`MIGRATION_ROLLBACK_NOT_LATEST:${version}`);
    if (!accepted.has(applied[0].checksum)) throw new Error(`MIGRATION_CHECKSUM_MISMATCH:${version}`);
    await executor.query(migrationBody(downSql, `${version}.down`));
    await executor.query("DELETE FROM schema_migrations WHERE version=$1", [version]);
    return { version, status: "rolled_back", checksum };
  });
}

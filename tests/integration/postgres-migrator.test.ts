// Requirements: AR-006, AR-009, AR-010, DR-011
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rollbackMigration, runMigrations } from "@/src/platform/database/migrator";
import type { DatabaseExecutor, MigrationDatabase, SqlPrimitive } from "@/src/platform/database/executor";

function executor(queryable: { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> }): DatabaseExecutor {
  return {
    async query<T extends Record<string, unknown>>(sql: string, params: SqlPrimitive[] = []) {
      return (await queryable.query<T>(sql, params as unknown[])).rows;
    },
  };
}

describe("PostgreSQL migration runner", () => {
  let database: PGlite;
  let directory: string;
  let migrationDatabase: MigrationDatabase;

  beforeEach(async () => {
    database = new PGlite();
    directory = await mkdtemp(path.join(tmpdir(), "nexus-migrations-"));
    migrationDatabase = {
      ...executor(database),
      async transaction<T>(work: (scoped: DatabaseExecutor) => Promise<T>) {
        return database.transaction((transaction) => work(executor(transaction)));
      },
    };
  });

  afterEach(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("applies wrapped migration files and version receipts in one reserved transaction", async () => {
    await writeFile(path.join(directory, "0001_wrapped.sql"), "BEGIN;\nCREATE TABLE migration_probe(id integer PRIMARY KEY);\nCOMMIT;\n", "utf8");
    await writeFile(path.join(directory, "0002_unwrapped.sql"), "ALTER TABLE migration_probe ADD COLUMN label text;\n", "utf8");
    expect((await runMigrations(migrationDatabase, directory)).map(({ version, status }) => ({ version, status }))).toEqual([
      { version: "0001_wrapped", status: "applied" },
      { version: "0002_unwrapped", status: "applied" },
    ]);
    expect((await runMigrations(migrationDatabase, directory)).every(({ status }) => status === "skipped")).toBe(true);
    expect((await database.query<{ count: number }>("SELECT count(*)::int AS count FROM schema_migrations")).rows[0].count).toBe(2);
  });

  it("rolls back schema changes and the receipt when a migration batch fails", async () => {
    await writeFile(path.join(directory, "0001_valid.sql"), "CREATE TABLE should_rollback(id integer PRIMARY KEY);\n", "utf8");
    await writeFile(path.join(directory, "0002_invalid.sql"), "ALTER TABLE table_that_does_not_exist ADD COLUMN broken text;\n", "utf8");
    await expect(runMigrations(migrationDatabase, directory)).rejects.toThrow();
    expect((await database.query<{ name: string | null }>("SELECT to_regclass('public.should_rollback')::text AS name")).rows[0].name).toBeNull();
    expect((await database.query<{ count: number }>("SELECT count(*)::int AS count FROM schema_migrations")).rows[0].count).toBe(0);
  });

  it("校验和对换行风格不敏感：CRLF 检出不会把已应用的迁移判成'被改过'", async () => {
    const lf = "BEGIN;\nCREATE TABLE line_ending_probe(id integer PRIMARY KEY);\nCOMMIT;\n";
    const crlf = lf.replace(/\n/g, "\r\n");
    await writeFile(path.join(directory, "0001_line_endings.sql"), crlf, "utf8");
    expect((await runMigrations(migrationDatabase, directory))[0]).toMatchObject({ version: "0001_line_endings", status: "applied" });
    const recorded = (await database.query<{ checksum: string }>("SELECT checksum FROM schema_migrations WHERE version='0001_line_endings'")).rows[0].checksum;

    // 同一个迁移换成 LF 检出（内容一字未改）：应当被认成同一份，跳过而不是报错。
    await writeFile(path.join(directory, "0001_line_endings.sql"), lf, "utf8");
    expect((await runMigrations(migrationDatabase, directory))[0]).toMatchObject({ status: "skipped" });
    expect((await database.query<{ checksum: string }>("SELECT checksum FROM schema_migrations WHERE version='0001_line_endings'")).rows[0].checksum).toBe(recorded);

    // 内容真的改了：必须继续报错（归一化不能把"历史迁移被篡改"也一起放过）。
    await writeFile(path.join(directory, "0001_line_endings.sql"), "BEGIN;\nCREATE TABLE line_ending_probe(id bigint PRIMARY KEY);\nCOMMIT;\n", "utf8");
    await expect(runMigrations(migrationDatabase, directory)).rejects.toThrow("MIGRATION_CHECKSUM_MISMATCH:0001_line_endings");
  });

  it("历史库的原始字节收据被接受并就地升级成归一化口径（只升一次）", async () => {
    const lf = "BEGIN;\nCREATE TABLE legacy_receipt_probe(id integer PRIMARY KEY);\nCOMMIT;\n";
    const crlf = lf.replace(/\n/g, "\r\n");
    // 模拟"上一批是按 CRLF 原始字节记的收据"：先用 CRLF 文件跑一遍并手工把收据改成原始字节口径。
    await writeFile(path.join(directory, "0001_legacy.sql"), crlf, "utf8");
    await runMigrations(migrationDatabase, directory);
    const legacy = createHash("sha256").update(crlf).digest("hex");
    await database.query("UPDATE schema_migrations SET checksum=$1 WHERE version='0001_legacy'", [legacy]);

    // 换行改了、收据还是历史口径：必须被接受（而不是把整个迁移卡死），并把收据升级。
    await writeFile(path.join(directory, "0001_legacy.sql"), lf, "utf8");
    expect((await runMigrations(migrationDatabase, directory))[0]).toMatchObject({ status: "skipped" });
    const upgraded = (await database.query<{ checksum: string }>("SELECT checksum FROM schema_migrations WHERE version='0001_legacy'")).rows[0].checksum;
    expect(upgraded).not.toBe(legacy);
    expect(upgraded).toBe(createHash("sha256").update(lf).digest("hex"));

    // 升级之后仍是"内容变了就报错"。
    await writeFile(path.join(directory, "0001_legacy.sql"), "BEGIN;\nCREATE TABLE legacy_receipt_probe(id bigint PRIMARY KEY);\nCOMMIT;\n", "utf8");
    await expect(runMigrations(migrationDatabase, directory)).rejects.toThrow("MIGRATION_CHECKSUM_MISMATCH:0001_legacy");
  });

  it("rolls back and reapplies the Pi run migration only when it is the latest receipt", async () => {
    await writeFile(path.join(directory, "0001_base.sql"), "CREATE TABLE migration_base(id integer PRIMARY KEY);\n", "utf8");
    await writeFile(path.join(directory, "0002_pi.sql"), "CREATE TABLE pi_run_commands(id integer PRIMARY KEY);\n", "utf8");
    await mkdir(path.join(directory, "down"), { recursive: true });
    await writeFile(path.join(directory, "down", "0002_pi.sql"), "DROP TABLE pi_run_commands;\n", "utf8");

    await runMigrations(migrationDatabase, directory, { throughVersion: "0002_pi" });
    expect((await database.query<{ name: string | null }>("SELECT to_regclass('public.pi_run_commands')::text AS name")).rows[0].name).toBe("pi_run_commands");
    const rolledBack = await rollbackMigration(migrationDatabase, directory, "0002_pi");
    expect(rolledBack.status).toBe("rolled_back");
    expect((await database.query<{ name: string | null }>("SELECT to_regclass('public.pi_run_commands')::text AS name")).rows[0].name).toBeNull();

    const reapplied = await runMigrations(migrationDatabase, directory, { throughVersion: "0002_pi" });
    expect(reapplied.at(-1)).toMatchObject({ version: "0002_pi", status: "applied" });
    expect((await database.query<{ name: string | null }>("SELECT to_regclass('public.pi_run_commands')::text AS name")).rows[0].name).toBe("pi_run_commands");
  });
});

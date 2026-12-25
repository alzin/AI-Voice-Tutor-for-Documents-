import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

import { DocumentPagesStore } from "@/application/services/document-pages-store";
import { ExtractionLease } from "@/application/services/extraction-lease";
import { PreconditionFailedError } from "@/domain/errors/app-error";
import type { Logger } from "@/domain/services/logger";
import type { StateStore } from "@/domain/services/state-store";
import { MigratingStateStore } from "@/infrastructure/services/storage/migrating-state-store";
import {
  PostgresStateStore,
  type SqlRunner
} from "@/infrastructure/services/storage/postgres-state-store";

const silent: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  detail: () => undefined,
  preview: (text) => text,
  scope: () => silent
};

/** A real Postgres (compiled to WASM, in memory) answering in the shapes TypeORM's `query()` uses. */
function database(): SqlRunner & { statements: string[] } {
  const pool = new PGlite();
  const statements: string[] = [];
  return {
    statements,
    async query(sql: string, parameters: unknown[] = []): Promise<unknown> {
      statements.push(sql.trim().split(/\s+/)[0]!.toUpperCase());
      const result = await pool.query(sql, parameters);
      const command = sql.trim().slice(0, 6).toUpperCase();
      return command === "UPDATE" || command === "DELETE"
        ? [result.rows, result.affectedRows ?? result.rows.length]
        : result.rows;
    }
  };
}

const json = (value: unknown): Buffer => Buffer.from(JSON.stringify(value), "utf-8");

test("create-if-absent and compare-and-swap behave like S3 conditional writes", async () => {
  const store = new PostgresStateStore(database());

  assert.equal(await store.get("a"), null);
  await store.put({ key: "a", body: json(1), contentType: "x", ifNoneMatch: "*" });
  await assert.rejects(
    store.put({ key: "a", body: json(2), contentType: "x", ifNoneMatch: "*" }),
    PreconditionFailedError
  );

  const first = await store.get("a");
  assert.equal(first?.body.toString(), "1");
  await store.put({ key: "a", body: json(2), contentType: "x", ifMatch: first!.eTag });
  await assert.rejects(
    store.put({ key: "a", body: json(3), contentType: "x", ifMatch: first!.eTag }),
    PreconditionFailedError,
    "a stale version must not overwrite"
  );
  assert.equal((await store.get("a"))?.body.toString(), "2");

  await assert.rejects(
    store.put({ key: "missing", body: json(1), contentType: "x", ifMatch: "1" }),
    PreconditionFailedError,
    "ifMatch never creates a row"
  );

  await store.delete("a");
  assert.equal(await store.get("a"), null);
});

test("page text merges and survives concurrent writers", async () => {
  const pages = new DocumentPagesStore(new PostgresStateStore(database()), silent, 5);

  await Promise.all(
    [1, 2, 3, 4, 5, 6].map((pageNumber) =>
      pages.mergePages("u", "d", [{ pageNumber, text: `p${pageNumber}` }], { pageCount: 6 })
    )
  );

  const file = (await pages.read("u", "d"))?.file;
  assert.deepEqual(Object.keys(file?.pages ?? {}).sort(), ["1", "2", "3", "4", "5", "6"]);
  assert.equal(file?.done, true);
});

test("only one worker holds the lease, and a lost lease cannot be renewed", async () => {
  const lease = new ExtractionLease(new PostgresStateStore(database()), silent, 60);

  const [a, b] = await Promise.all([lease.acquire("u", "d", "A"), lease.acquire("u", "d", "B")]);
  const winner = a ?? b;
  assert.ok(winner && !(a && b), "exactly one acquire wins");

  assert.equal(await winner.renew([3, 4]), true);
  assert.deepEqual(await lease.activePages("u", "d"), [3, 4]);

  await winner.release();
  assert.equal(await winner.renew(), false);
  assert.ok(await lease.acquire("u", "d", "C"), "free again after release");
});

test("an old document's pages.json is read from object storage once, then lives in Postgres", async () => {
  let legacyReads = 0;
  const legacy: StateStore = {
    async get(key) {
      legacyReads += 1;
      return key === "u/d/pages.json"
        ? {
          body: json({ version: 1, pageCount: 2, pages: { "1": "old" }, failed: [], attempts: {} }),
          contentType: "application/json",
          eTag: "s3-etag"
        }
        : null;
    },
    put: async () => assert.fail("nothing is written back to object storage"),
    delete: async () => undefined
  };
  const store = new MigratingStateStore(new PostgresStateStore(database()), legacy);
  const pages = new DocumentPagesStore(store, silent, 5);
  const lease = new ExtractionLease(store, silent, 60);

  assert.equal((await pages.read("u", "d"))?.file.pages["1"], "old");
  await pages.mergePages("u", "d", [{ pageNumber: 2, text: "new" }]);
  const readsAfterMove = legacyReads;

  const file = (await pages.read("u", "d"))?.file;
  assert.deepEqual(file?.pages, { "1": "old", "2": "new" });
  assert.equal(file?.done, true);

  await lease.activePages("u", "d");
  await pages.read("u", "d");
  assert.equal(legacyReads, readsAfterMove, "no further object-storage reads");
});

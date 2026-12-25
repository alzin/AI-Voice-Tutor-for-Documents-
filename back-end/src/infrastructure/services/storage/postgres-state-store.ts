import { PreconditionFailedError } from "@/domain/errors/app-error";
import type { RetrievedFile, StoredFileInput } from "@/domain/services/file-storage";
import type { StateStore } from "@/domain/services/state-store";

/** The one call this store needs; a TypeORM DataSource satisfies it. */
export interface SqlRunner {
  query(sql: string, parameters?: unknown[]): Promise<unknown>;
}

const TABLE = "extraction_state";

/**
 * Keeps extraction state in Postgres instead of object storage. Polling a row
 * is a local query, where polling an S3 object was a billed request and a
 * cross-cloud download every few seconds per open browser tab.
 *
 * The row's integer `version` plays the role of the S3 ETag.
 */
export class PostgresStateStore implements StateStore {
  private ready: Promise<void> | null = null;

  constructor(private readonly sql: SqlRunner) { }

  async get(key: string): Promise<RetrievedFile | null> {
    await this.ensureTable();
    const rows = rowsOf(
      await this.sql.query(`SELECT body, version FROM ${TABLE} WHERE key = $1`, [key])
    );
    const row = rows[0];
    if (!row) return null;
    return {
      body: Buffer.from(String(row.body), "utf-8"),
      contentType: "application/json",
      eTag: String(row.version)
    };
  }

  async put(input: StoredFileInput): Promise<void> {
    await this.ensureTable();
    const body = input.body.toString("utf-8");

    if (input.ifMatch !== undefined) {
      const version = Number(input.ifMatch);
      const rows = Number.isInteger(version)
        ? rowsOf(
          await this.sql.query(
            `UPDATE ${TABLE} SET body = $2, version = version + 1, updated_at = now()
               WHERE key = $1 AND version = $3 RETURNING version`,
            [input.key, body, version]
          )
        )
        : [];
      if (rows.length === 0) throw new PreconditionFailedError();
      return;
    }

    if (input.ifNoneMatch === "*") {
      const rows = rowsOf(
        await this.sql.query(
          `INSERT INTO ${TABLE} (key, body) VALUES ($1, $2)
             ON CONFLICT (key) DO NOTHING RETURNING version`,
          [input.key, body]
        )
      );
      if (rows.length === 0) throw new PreconditionFailedError();
      return;
    }

    await this.sql.query(
      `INSERT INTO ${TABLE} (key, body) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE
         SET body = EXCLUDED.body, version = ${TABLE}.version + 1, updated_at = now()`,
      [input.key, body]
    );
  }

  async delete(key: string): Promise<void> {
    await this.ensureTable();
    await this.sql.query(`DELETE FROM ${TABLE} WHERE key = $1`, [key]);
  }

  /** Creates the table on first use, so no migration step is needed to deploy. */
  private ensureTable(): Promise<void> {
    this.ready ??= this.sql
      .query(
        `CREATE TABLE IF NOT EXISTS ${TABLE} (
           key text PRIMARY KEY,
           body text NOT NULL,
           version integer NOT NULL DEFAULT 1,
           updated_at timestamptz NOT NULL DEFAULT now()
         )`
      )
      .then(() => undefined)
      .catch((error: unknown) => {
        this.ready = null;
        throw error;
      });
    return this.ready;
  }
}

type Row = Record<string, unknown>;

/** TypeORM answers UPDATE/DELETE with `[rows, affected]`; everything else with rows. */
function rowsOf(result: unknown): Row[] {
  if (!Array.isArray(result)) return [];
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === "number") {
    return result[0] as Row[];
  }
  return result as Row[];
}

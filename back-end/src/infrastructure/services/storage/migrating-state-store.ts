import type { RetrievedFile, StoredFileInput } from "@/domain/services/file-storage";
import type { StateStore } from "@/domain/services/state-store";

const PAGES_SUFFIX = "/pages.json";

/**
 * Reads and writes the primary store, and falls back to the old object-storage
 * copy of `pages.json` for documents extracted before the move. A legacy copy
 * is returned without an ETag, so the next write creates the primary row and
 * the document never touches object storage for this again.
 *
 * Leases are short-lived and are not looked up in the legacy store.
 */
export class MigratingStateStore implements StateStore {
  constructor(
    private readonly primary: StateStore,
    private readonly legacy: StateStore
  ) { }

  async get(key: string): Promise<RetrievedFile | null> {
    const current = await this.primary.get(key);
    if (current || !key.endsWith(PAGES_SUFFIX)) return current;
    const old = await this.legacy.get(key);
    return old ? { body: old.body, contentType: old.contentType } : null;
  }

  put(input: StoredFileInput): Promise<void> {
    return this.primary.put(input);
  }

  async delete(key: string): Promise<void> {
    await this.primary.delete(key);
    if (key.endsWith(PAGES_SUFFIX)) await this.legacy.delete(key);
  }
}

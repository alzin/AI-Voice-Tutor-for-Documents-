import type { RetrievedFile, StoredFileInput } from "@/domain/services/file-storage";

/**
 * Small, frequently rewritten records (page text, the extraction lease) with
 * compare-and-swap writes: `ifNoneMatch: "*"` creates only if absent,
 * `ifMatch` replaces only the version that was read. A failed condition
 * throws PreconditionFailedError.
 */
export interface StateStore {
  get(key: string): Promise<RetrievedFile | null>;
  put(input: StoredFileInput): Promise<void>;
  delete(key: string): Promise<void>;
}

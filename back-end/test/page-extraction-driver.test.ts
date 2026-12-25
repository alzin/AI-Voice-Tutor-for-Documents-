import assert from "node:assert/strict";
import { test } from "node:test";

import type { PageExtractionEvent } from "@/application/dto/page-extraction-event";
import { AsyncEventQueue } from "@/application/services/async-event-queue";
import { DocumentPagesStore } from "@/application/services/document-pages-store";
import { PageExtractionDriver } from "@/application/services/page-extraction-driver";
import type { DocumentPage } from "@/domain/entities/document";
import { PreconditionFailedError } from "@/domain/errors/app-error";
import type { DocumentTextExtractor } from "@/domain/services/document-text-extractor";
import type {
  FileStorage,
  RetrievedFile,
  StoredFileInput,
  StoredFileMetadata
} from "@/domain/services/file-storage";
import type { Logger } from "@/domain/services/logger";

const PDF_KEY = "user/doc/file.pdf";

class MemoryStorage implements FileStorage {
  private readonly objects = new Map<string, { body: Buffer; eTag: string }>();
  private version = 0;

  constructor() {
    this.objects.set(PDF_KEY, { body: Buffer.from("%PDF"), eTag: "pdf" });
  }

  async put(input: StoredFileInput): Promise<void> {
    const current = this.objects.get(input.key);
    if (input.ifNoneMatch === "*" && current) throw new PreconditionFailedError("exists");
    if (input.ifMatch && current?.eTag !== input.ifMatch) {
      throw new PreconditionFailedError("changed");
    }
    this.version += 1;
    this.objects.set(input.key, { body: input.body, eTag: `v${this.version}` });
  }

  async downloadToFile(): Promise<boolean> {
    return false;
  }

  async putFile(): Promise<void> {
    throw new Error("not used");
  }

  async get(key: string): Promise<RetrievedFile | null> {
    const found = this.objects.get(key);
    return found ? { body: found.body, contentType: "application/json", eTag: found.eTag } : null;
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async presignPut(): Promise<string> {
    return "http://storage.test/put";
  }

  async presignGet(): Promise<string> {
    return "http://storage.test/file.pdf";
  }

  async head(key: string): Promise<StoredFileMetadata | null> {
    return this.objects.has(key) ? { size: 4, contentType: "application/pdf" } : null;
  }
}

const silent: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  detail: () => undefined,
  preview: (text) => text,
  scope: () => silent
};

/** Records every OCR call; `fails` decides which pages blow up. */
class CountingExtractor implements DocumentTextExtractor {
  readonly calls: number[][] = [];

  constructor(private readonly fails: (page: number) => boolean) { }

  async extractPages(_url: string, pages: number[]): Promise<DocumentPage[]> {
    this.calls.push([...pages]);
    if (pages.some(this.fails)) throw new Error("OCR function /extract-pages → 503");
    return pages.map((pageNumber) => ({ documentId: "doc", pageNumber, text: `page ${pageNumber}` }));
  }

  callsFor(page: number): number {
    return this.calls.filter((batch) => batch.includes(page)).length;
  }
}

function setup(
  extractor: DocumentTextExtractor,
  overrides: { maxPageAttempts?: number; breakerFailures?: number; concurrency?: number } = {}
) {
  const maxPageAttempts = overrides.maxPageAttempts ?? 5;
  const storage = new MemoryStorage();
  const store = new DocumentPagesStore(storage, silent, maxPageAttempts);
  const driver = new PageExtractionDriver(storage, extractor, store, {
    batchSize: 1,
    concurrency: overrides.concurrency ?? 5,
    sourceUrlTtlSeconds: 60,
    maxPageAttempts,
    breakerFailures: overrides.breakerFailures ?? 8,
    flushEveryPages: 16,
    flushEveryMs: 5_000,
    activeReportIntervalMs: 5_000
  });
  const drive = (pageCount: number): Promise<void> =>
    driver.drive(
      {
        userId: "user",
        documentId: "doc",
        storagePath: PDF_KEY,
        pageCount,
        signal: new AbortController().signal,
        queue: new AsyncEventQueue<PageExtractionEvent>(),
        log: silent
      },
      null
    );
  return { store, drive };
}

test("a dead OCR service costs a handful of calls, not dozens per page", async () => {
  const extractor = new CountingExtractor(() => true);
  const { store, drive } = setup(extractor);

  await drive(300);

  // Breaker trips at 8 consecutive failures; up to 4 more workers were already
  // in flight. The old code made up to 60 calls per page (18,000 here).
  assert.ok(
    extractor.calls.length <= 12,
    `expected at most 12 OCR calls, got ${extractor.calls.length}`
  );

  const file = (await store.read("user", "doc"))?.file;
  assert.equal(file?.done, true, "document is settled, so nothing re-queues it");
  assert.equal(file?.failed.length, 300);
  assert.equal(Object.keys(file?.pages ?? {}).length, 0);
});

test("a healthy OCR service is called exactly once per page", async () => {
  const extractor = new CountingExtractor(() => false);
  const { store, drive } = setup(extractor);

  await drive(40);

  assert.equal(extractor.calls.length, 40);
  const file = (await store.read("user", "doc"))?.file;
  assert.equal(file?.done, true);
  assert.equal(Object.keys(file?.pages ?? {}).length, 40);
  assert.deepEqual(file?.failed, []);
});

test("one bad page is tried once per attempt and does not sink the rest", async () => {
  const extractor = new CountingExtractor((page) => page === 2);
  const { store, drive } = setup(extractor, { maxPageAttempts: 1 });

  await drive(3);

  assert.equal(extractor.callsFor(2), 1, "a failed single-page batch is not re-sent");
  assert.equal(extractor.calls.length, 3);
  const file = (await store.read("user", "doc"))?.file;
  assert.equal(file?.done, true);
  assert.deepEqual(file?.failed, [2]);
  assert.deepEqual(Object.keys(file?.pages ?? {}).sort(), ["1", "3"]);
});

import type { DocumentPagesStore } from "@/application/services/document-pages-store";
import { abortableSleep, type PageExtractionSession } from "@/application/services/page-extraction-session";
import { PageWriteBuffer } from "@/application/services/page-write-buffer";
import type { DocumentPagesFile } from "@/domain/entities/document-pages";
import { pagesNeedingWork } from "@/domain/entities/document-pages";
import { NotFoundError } from "@/domain/errors/app-error";
import type { DocumentTextExtractor } from "@/domain/services/document-text-extractor";
import type { FileStorage } from "@/domain/services/file-storage";

export interface PageExtractionDriverOptions {
  readonly batchSize: number;
  readonly concurrency: number;
  readonly sourceUrlTtlSeconds: number;
  readonly maxPageAttempts: number;
  /**
   * Consecutive page failures, with no success in between, after which the
   * driver stops calling the OCR service for this document and gives up on
   * the pages still pending. Bounds what a broken OCR service can cost.
   */
  readonly breakerFailures: number;
  readonly flushEveryPages: number;
  readonly flushEveryMs: number;
  readonly activeReportIntervalMs: number;
}

/** Tracks back-to-back failures across the workers of one drive. */
class CircuitBreaker {
  private consecutive = 0;
  private open = false;

  constructor(private readonly threshold: number) { }

  get tripped(): boolean {
    return this.open;
  }

  success(): void {
    this.consecutive = 0;
  }

  failure(): void {
    this.consecutive += 1;
    if (this.consecutive >= this.threshold) this.open = true;
  }
}

export class PageExtractionDriver {
  constructor(
    private readonly storage: FileStorage,
    private readonly extractor: DocumentTextExtractor,
    private readonly pagesStore: DocumentPagesStore,
    private readonly options: PageExtractionDriverOptions
  ) { }

  nextBatch(file: DocumentPagesFile | null, pageCount: number): number[] {
    return pagesNeedingWork(file, pageCount, this.options.maxPageAttempts).slice(
      0,
      this.normalized(this.options.batchSize)
    );
  }

  async drive(session: PageExtractionSession, known: DocumentPagesFile | null): Promise<void> {
    const { documentId, pageCount, signal, queue, log } = session;
    if (!(await this.storage.head(session.storagePath))) {
      throw new NotFoundError("The document file could not be found.");
    }

    const pdfUrl = await this.storage.presignGet(session.storagePath, {
      expiresInSeconds: this.options.sourceUrlTtlSeconds,
      contentType: "application/pdf"
    });

    const model = await this.resolveModel(pdfUrl, session);

    const buffer = new PageWriteBuffer(
      this.pagesStore,
      session.userId,
      documentId,
      pageCount,
      this.options.maxPageAttempts,
      known,
      {
        flushEveryPages: this.options.flushEveryPages,
        flushEveryMs: this.options.flushEveryMs
      }
    );

    const concurrency = this.normalized(this.options.concurrency);
    log.info(
      `document ${documentId} · driving extraction of ${pageCount} page(s) · ` +
      `${concurrency} worker(s) × ${this.normalized(this.options.batchSize)} page(s)/request` +
      `${model ? ` · model=${model}` : ""}`
    );

    const active = new Set<number>();
    const stopReporting = this.reportActivePeriodically(session, active);
    const breaker = new CircuitBreaker(this.normalized(this.options.breakerFailures));

    try {
      for (let pass = 0; !signal.aborted && !breaker.tripped; pass += 1) {
        const targets = buffer.pending();
        if (targets.length === 0) break;

        if (pass > 0) {
          log.info(
            `document ${documentId} · retry pass ${pass} · ${targets.length} page(s) still pending`
          );
          await abortableSleep(this.retryBackoffMs(pass), signal);
          if (signal.aborted) break;
        }

        await this.runPool(session, pdfUrl, targets, buffer, model, active, breaker);
        await buffer.flush();
      }

      if (breaker.tripped) {
        await buffer.flush();
        const abandoned = buffer.pending();
        log.warn(
          `document ${documentId} · ${this.normalized(this.options.breakerFailures)} page(s) failed ` +
          `in a row · OCR looks unavailable · giving up on ${abandoned.length} pending page(s)`
        );
        await buffer.recordExhausted(abandoned);
        for (const page of abandoned) {
          queue.push({ event: "page-failed", data: { page } });
        }
      }
    } finally {
      stopReporting();
      await buffer.flush().catch((error) => {
        log.error(`document ${documentId} · could not persist extracted pages`, error);
      });
      await (session.reportActive?.([]) ?? Promise.resolve(true)).catch(() => undefined);
    }

    const remaining = buffer.pending().length;
    if (signal.aborted && remaining > 0) {
      log.info(`document ${documentId} · extraction paused · ${remaining} page(s) left`);
      return;
    }

    if (buffer.snapshot?.done) {
      log.info(`document ${documentId} · extraction complete`);
      queue.push({ event: "done", data: {} });
    }
  }

  private async runPool(
    session: PageExtractionSession,
    pdfUrl: string,
    targets: readonly number[],
    buffer: PageWriteBuffer,
    model: string | null,
    active: Set<number>,
    breaker: CircuitBreaker
  ): Promise<void> {
    const size = this.normalized(this.options.batchSize);
    let cursor = 0;
    const take = (): number[] => {
      const slice = targets.slice(cursor, cursor + size);
      cursor += slice.length;
      return [...slice];
    };

    const worker = async (): Promise<void> => {
      for (let batch = take(); batch.length > 0; batch = take()) {
        if (session.signal.aborted || breaker.tripped) return;
        await this.extractBatch(session, pdfUrl, batch, buffer, model, active, breaker);
      }
    };

    await Promise.all(
      Array.from({ length: this.normalized(this.options.concurrency) }, () => worker())
    );
  }

  private async extractBatch(
    session: PageExtractionSession,
    pdfUrl: string,
    pages: number[],
    buffer: PageWriteBuffer,
    model: string | null,
    active: Set<number>,
    breaker: CircuitBreaker
  ): Promise<void> {
    const { documentId, queue, log } = session;
    for (const page of pages) {
      active.add(page);
      queue.push({ event: "page-start", data: { page } });
    }

    try {
      const extracted = await this.extractor.extractPages(pdfUrl, pages, {
        ...(model ? { model } : {}),
        signal: session.signal
      });
      const textByPage = new Map(extracted.map((page) => [page.pageNumber, page.text]));
      await buffer.recordExtracted(
        pages.map((pageNumber) => ({
          pageNumber,
          text: textByPage.get(pageNumber) ?? ""
        }))
      );
      for (const page of pages) {
        queue.push({ event: "page-ready", data: { page } });
      }
      breaker.success();
    } catch (error) {
      if (session.signal.aborted) return;
      log.warn(`document ${documentId} · batch [${pages.join(", ")}] extraction failed`, error);
      if (pages.length > 1) {
        // Only a multi-page batch is worth splitting: one bad page should not
        // sink its neighbours. A single page has nothing to split, and
        // re-sending it here just doubled every failure.
        await this.extractPagesIndividually(session, pdfUrl, pages, buffer, model, breaker);
        return;
      }
      breaker.failure();
      await buffer.recordFailed(pages);
      for (const page of pages) {
        queue.push({ event: "page-failed", data: { page } });
      }
    } finally {
      for (const page of pages) active.delete(page);
    }
  }

  private async extractPagesIndividually(
    session: PageExtractionSession,
    pdfUrl: string,
    pages: number[],
    buffer: PageWriteBuffer,
    model: string | null,
    breaker: CircuitBreaker
  ): Promise<void> {
    const { documentId, queue, log } = session;
    for (const page of pages) {
      if (session.signal.aborted || breaker.tripped) return;
      try {
        const extracted = await this.extractor.extractPages(pdfUrl, [page], {
          ...(model ? { model } : {}),
          signal: session.signal
        });
        const text = extracted.find((item) => item.pageNumber === page)?.text ?? "";
        await buffer.recordExtracted([{ pageNumber: page, text }]);
        queue.push({ event: "page-ready", data: { page } });
        breaker.success();
      } catch (error) {
        if (session.signal.aborted) return;
        breaker.failure();
        log.warn(`document ${documentId} · page ${page} extraction failed`, error);
        await buffer.recordFailed([page]);
        queue.push({ event: "page-failed", data: { page } });
      }
    }
  }

  private reportActivePeriodically(
    session: PageExtractionSession,
    active: Set<number>
  ): () => void {
    const report = session.reportActive;
    if (!report) return () => undefined;

    let inFlight = false;
    const publish = (): void => {
      if (inFlight) return;
      inFlight = true;
      void report([...active].sort((a, b) => a - b))
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
        });
    };

    const timer = setInterval(publish, Math.max(1_000, this.options.activeReportIntervalMs));
    return () => clearInterval(timer);
  }

  private async resolveModel(
    pdfUrl: string,
    session: PageExtractionSession
  ): Promise<string | null> {
    if (!this.extractor.resolveModel) return null;
    try {
      return await this.extractor.resolveModel(pdfUrl, session.signal);
    } catch {
      // Detection is an optimisation. Falling through leaves the OCR service
      // detecting per request, exactly as it did before.
      return null;
    }
  }

  private retryBackoffMs(pass: number): number {
    return Math.min(30_000, 2_000 * 2 ** (pass - 1));
  }

  private normalized(value: number): number {
    const size = Math.floor(value);
    return Number.isFinite(size) && size >= 1 ? size : 1;
  }
}

import type { EnvConfig } from "@/config/env.config";
import type { DocumentPage } from "@/domain/entities/document";
import type {
  DocumentTextExtractor,
  ExtractPagesOptions
} from "@/domain/services/document-text-extractor";
import type { Logger } from "@/domain/services/logger";

interface RemotePage {
  page_number: number;
  text: string;
}
interface ExtractResponse {
  pages: RemotePage[];
}
interface DetectModelResponse {
  model?: string;
}

// Only "no instance free right now" is retried here. Everything else — a
// crashed instance (502/503), a gateway timeout (504), a client timeout or a
// dropped connection — is a page failure the caller records and budgets.
// Retrying those at this layer multiplied with the caller's own retries and
// made the OCR service re-download the same PDF dozens of times per page.
const RETRYABLE_STATUSES = new Set([429]);

// Hard ceiling regardless of OCR_SERVICE_MAX_ATTEMPTS, so a misconfigured
// environment cannot bring the retry storm back.
const MAX_SATURATION_ATTEMPTS = 3;

const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

class OcrRequestError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryable: boolean,
    readonly retryAfterMs: number | null
  ) {
    super(message);
    this.name = "OcrRequestError";
  }
}

export class RemoteOcrTextExtractor implements DocumentTextExtractor {
  constructor(
    private readonly config: EnvConfig,
    private readonly logger: Logger
  ) { }

  async extractPages(
    pdfUrl: string,
    pageNumbers: number[],
    options?: ExtractPagesOptions
  ): Promise<DocumentPage[]> {
    if (pageNumbers.length === 0) return [];

    const started = Date.now();
    const body: Record<string, unknown> = { url: pdfUrl, pages: pageNumbers };
    if (options?.model) body.model = options.model;

    const result = await this.call<ExtractResponse>("/extract-pages", body, options?.signal);
    const pages = result.pages ?? [];

    this.logger
      .scope("remote-ocr")
      .info(
        `extracted ${pages.length}/${pageNumbers.length} page(s) via s3-url in ` +
        `${Date.now() - started}ms (model=${options?.model ?? "auto"})`
      );

    return pages
      .map((page) => ({ pageNumber: page.page_number, text: page.text }))
      .sort((a, b) => a.pageNumber - b.pageNumber);
  }

  async resolveModel(pdfUrl: string, signal?: AbortSignal): Promise<string | null> {
    try {
      const result = await this.call<DetectModelResponse>(
        "/detect-model",
        { url: pdfUrl },
        signal
      );
      return result.model ?? null;
    } catch (error) {
      this.logger
        .scope("remote-ocr")
        .warn("model detection unavailable — falling back to per-request detection", error);
      return null;
    }
  }

  private async call<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const attempts = Math.min(
      MAX_SATURATION_ATTEMPTS,
      Math.max(1, this.config.OCR_SERVICE_MAX_ATTEMPTS)
    );
    let lastError: unknown;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (signal?.aborted) throw new Error("Extraction aborted.");
      try {
        return await this.callOnce<T>(path, body, signal);
      } catch (error) {
        lastError = error;
        const retryable = error instanceof OcrRequestError && error.retryable;
        if (!retryable || attempt === attempts || signal?.aborted) break;

        const delay = this.backoffMs(attempt, (error as OcrRequestError).retryAfterMs);
        this.logger
          .scope("remote-ocr")
          .info(
            `${path} → ${(error as OcrRequestError).status ?? "network error"} · ` +
            `backing off ${delay}ms (attempt ${attempt}/${attempts})`
          );
        await sleep(delay, signal);
      }
    }
    throw lastError;
  }

  private async callOnce<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new Error("OCR request timed out.")),
      this.config.OCR_SERVICE_TIMEOUT_MS
    );
    const unlink = link(signal, controller);

    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (this.config.OCR_SERVICE_TOKEN) {
        headers["X-OCR-Token"] = this.config.OCR_SERVICE_TOKEN;
      }
      const response = await fetch(`${this.config.OCR_SERVICE_URL}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      });

      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 300);
        throw new OcrRequestError(
          `OCR function ${path} → ${response.status} ${detail}`,
          response.status,
          RETRYABLE_STATUSES.has(response.status),
          retryAfterMs(response.headers.get("retry-after"))
        );
      }
      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof OcrRequestError) throw error;

      if (signal?.aborted) throw error;
      throw new OcrRequestError(
        `OCR function ${path} → ${(error as Error)?.message ?? "network error"}`,
        null,
        false,
        null
      );
    } finally {
      clearTimeout(timeout);
      unlink();
    }
  }

  private backoffMs(attempt: number, retryAfter: number | null): number {
    if (retryAfter !== null) return Math.min(MAX_BACKOFF_MS, retryAfter);
    const exponential = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (attempt - 1));

    return Math.floor(exponential / 2 + Math.random() * (exponential / 2));
  }
}

function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
}

function link(signal: AbortSignal | undefined, controller: AbortController): () => void {
  if (!signal) return () => undefined;
  if (signal.aborted) {
    controller.abort(signal.reason);
    return () => undefined;
  }
  const onAbort = (): void => controller.abort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

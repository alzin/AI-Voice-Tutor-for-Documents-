import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import type { PdfPageCounter } from "@/domain/services/pdf-page-counter";
import type { Logger } from "@/domain/services/logger";
import type {
  PdfCompressionResult,
  PdfCompressionSource,
  PdfCompressor
} from "@/domain/services/pdf-compressor";

const execFileAsync = promisify(execFile);

export interface GhostscriptOptions {
  readonly enabled: boolean;
  readonly minBytes: number;
  /** Files larger than this are stored as uploaded, without being downloaded. */
  readonly maxBytes: number;
  readonly preset: string;
  readonly minGain: number;
  readonly timeoutMs: number;
}

const noop = async (): Promise<void> => undefined;

export class GhostscriptPdfCompressor implements PdfCompressor {
  private binaryMissing = false;
  /**
   * One compression at a time per process. The temp directory is RAM-backed on
   * Cloud Run and Ghostscript's own memory is on top of it, so parallel runs
   * would add up against the container limit.
   */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly pageCounter: PdfPageCounter,
    private readonly logger: Logger,
    private readonly options: GhostscriptOptions
  ) { }

  compress(source: PdfCompressionSource): Promise<PdfCompressionResult> {
    const skipped = this.skipReason(source.bytes);
    if (skipped) {
      return Promise.resolve(this.kept(source.bytes, skipped));
    }
    const run = this.queue.then(() => this.compressNow(source));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private skipReason(bytes: number): PdfCompressionResult["skippedReason"] | null {
    if (!this.options.enabled || this.binaryMissing) return "disabled";
    if (bytes < this.options.minBytes) return "below-threshold";
    if (this.options.maxBytes > 0 && bytes > this.options.maxBytes) return "above-limit";
    return null;
  }

  private kept(
    bytes: number,
    skippedReason: PdfCompressionResult["skippedReason"]
  ): PdfCompressionResult {
    return {
      compressed: false,
      bytesBefore: bytes,
      bytesAfter: bytes,
      skippedReason,
      dispose: noop
    };
  }

  private async compressNow(source: PdfCompressionSource): Promise<PdfCompressionResult> {
    const log = this.logger.scope("pdf-compress");
    const workDir = await mkdtemp(join(tmpdir(), "pdfmin-"));
    const dispose = async (): Promise<void> => {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    };
    const inputPath = join(workDir, `${randomUUID()}.pdf`);
    const outputPath = join(workDir, `${randomUUID()}.min.pdf`);

    try {
      if (!(await source.saveTo(inputPath))) {
        await dispose();
        return this.kept(source.bytes, "missing");
      }
      const { size: bytesBefore } = await stat(inputPath);

      const startedAt = Date.now();
      await execFileAsync("gs", this.buildArgs(inputPath, outputPath), {
        timeout: this.options.timeoutMs,
        // Ghostscript chatters on stdout; keep the buffer generous so a noisy
        // run is never mistaken for a failure.
        maxBuffer: 8 * 1024 * 1024
      });
      const elapsedMs = Date.now() - startedAt;

      const { size: bytesAfter } = await stat(outputPath);
      const gain = 1 - bytesAfter / bytesBefore;

      if (gain < this.options.minGain) {
        log.info(
          `kept original — ${formatMb(bytesBefore)} → ${formatMb(bytesAfter)} ` +
          `(${formatPercent(gain)} gain, below ${formatPercent(this.options.minGain)})`
        );
        await dispose();
        return this.kept(bytesBefore, "no-gain");
      }

      // A preset that silently dropped pages would quietly break every
      // citation into the missing range, so this is a hard gate. The two
      // files are read one after the other so only one is in memory at a time.
      const pagesBefore = await this.countPages(inputPath);
      const pagesAfter = await this.countPages(outputPath);
      if (pagesBefore !== pagesAfter) {
        log.warn(
          `discarded compressed copy — page count changed ` +
          `${pagesBefore} → ${pagesAfter}`
        );
        await dispose();
        return this.kept(bytesBefore, "page-count-changed");
      }

      log.info(
        `compressed ${formatMb(bytesBefore)} → ${formatMb(bytesAfter)} ` +
        `(−${formatPercent(gain)}, ${pagesAfter} pages, ${(elapsedMs / 1000).toFixed(1)}s)`
      );

      return { compressed: true, bytesBefore, bytesAfter, outputPath, dispose };
    } catch (error) {
      this.noteFailure(error, log);
      await dispose();
      return this.kept(source.bytes, "failed");
    }
  }

  private async countPages(path: string): Promise<number> {
    return this.pageCounter.countPages(await readFile(path));
  }

  private buildArgs(inputPath: string, outputPath: string): string[] {
    return [
      "-sDEVICE=pdfwrite",
      "-dCompatibilityLevel=1.4",
      `-dPDFSETTINGS=/${this.options.preset}`,
      "-dNOPAUSE",
      "-dBATCH",
      "-dQUIET",
      "-dSAFER",
      "-dAutoRotatePages=/None",
      "-dPrinted=false",
      `-sOutputFile=${outputPath}`,
      inputPath
    ];
  }

  /** Distinguishes "no Ghostscript installed" from a per-file failure. */
  private noteFailure(error: unknown, log: ReturnType<Logger["scope"]>): void {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      this.binaryMissing = true;
      log.warn(
        "ghostscript (gs) not found — storing originals. " +
        "Install it in the runtime image to enable compression."
      );
      return;
    }
    const reason = code === "ETIMEDOUT" ? "timed out" : "failed";
    log.warn(`compression ${reason} — storing the original file`);
  }
}

function formatMb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function formatPercent(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

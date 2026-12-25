import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";

import type { Logger } from "@/domain/services/logger";
import type { PdfPageCounter } from "@/domain/services/pdf-page-counter";
import { GhostscriptPdfCompressor } from "@/infrastructure/services/pdf/ghostscript-pdf-compressor";

const MB = 1024 * 1024;

const scoped = { info() { }, warn() { }, error() { }, debug() { } };
const logger = { ...scoped, scope: () => scoped } as unknown as Logger;
const pageCounter: PdfPageCounter = { countPages: async () => 1 };

function compressor(overrides: Partial<{ enabled: boolean; maxBytes: number }> = {}) {
  return new GhostscriptPdfCompressor(pageCounter, logger, {
    enabled: true,
    minBytes: 4 * MB,
    maxBytes: 60 * MB,
    preset: "ebook",
    minGain: 0.1,
    timeoutMs: 5_000,
    ...overrides
  });
}

test("a file above the limit is never downloaded", async () => {
  let downloads = 0;
  const result = await compressor().compress({
    bytes: 200 * MB,
    saveTo: async () => {
      downloads += 1;
      return true;
    }
  });

  assert.equal(downloads, 0);
  assert.equal(result.compressed, false);
  assert.equal(result.skippedReason, "above-limit");
  assert.equal(result.bytesAfter, 200 * MB);
});

test("small files and a disabled compressor are never downloaded", async () => {
  let downloads = 0;
  const saveTo = async () => {
    downloads += 1;
    return true;
  };

  const small = await compressor().compress({ bytes: 1 * MB, saveTo });
  const disabled = await compressor({ enabled: false }).compress({ bytes: 10 * MB, saveTo });

  assert.equal(downloads, 0);
  assert.equal(small.skippedReason, "below-threshold");
  assert.equal(disabled.skippedReason, "disabled");
});

test("compressions run one at a time and clean up their temp directory", async () => {
  const subject = compressor();
  let running = 0;
  let peak = 0;
  const workDirs: string[] = [];
  const saveTo = async (path: string) => {
    running += 1;
    peak = Math.max(peak, running);
    workDirs.push(dirname(path));
    await new Promise((resolve) => setTimeout(resolve, 30));
    running -= 1;
    return false; // the object vanished: nothing to compress
  };

  const results = await Promise.all([
    subject.compress({ bytes: 10 * MB, saveTo }),
    subject.compress({ bytes: 10 * MB, saveTo }),
    subject.compress({ bytes: 10 * MB, saveTo })
  ]);

  assert.equal(peak, 1);
  assert.deepEqual(results.map((r) => r.skippedReason), ["missing", "missing", "missing"]);
  assert.equal(workDirs.length, 3);
  for (const dir of workDirs) assert.equal(existsSync(dir), false);
});

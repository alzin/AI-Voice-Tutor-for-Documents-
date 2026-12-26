export interface PdfCompressionSource {
  /** Size of the stored PDF in bytes. */
  readonly bytes: number;
  /** Writes the PDF to the given path. Resolves false when it no longer exists. */
  saveTo(path: string): Promise<boolean>;
}

export interface PdfCompressionResult {
  readonly compressed: boolean;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
  /** Path of the smaller copy. Set only when `compressed` is true. */
  readonly outputPath?: string;
  readonly skippedReason?:
  | "disabled"
  | "below-threshold"
  | "above-limit"
  | "missing"
  | "no-gain"
  | "page-count-changed"
  | "failed";
  /** Removes the temporary files. Call it once the output has been stored. */
  dispose(): Promise<void>;
}

export interface PdfCompressor {
  /**
   * Works on files, not buffers, and never asks for the PDF when it would be
   * skipped anyway, so a large upload cannot exhaust the process's memory.
   */
  compress(source: PdfCompressionSource): Promise<PdfCompressionResult>;
}

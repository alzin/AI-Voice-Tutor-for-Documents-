export interface StoredFileInput {
  readonly key: string;
  readonly body: Buffer;
  readonly contentType: string;
  readonly ifMatch?: string;
  readonly ifNoneMatch?: "*";
}

export interface StoredFileFromDisk {
  readonly key: string;
  readonly path: string;
  readonly size: number;
  readonly contentType: string;
}

export interface RetrievedFile {
  readonly body: Buffer;
  readonly contentType: string;
  readonly eTag?: string;
}

export interface StoredFileMetadata {
  readonly size: number;
  readonly contentType: string;
}

export interface PresignGetOptions {
  readonly expiresInSeconds?: number;
  readonly fileName?: string;
  readonly contentType?: string;
  readonly cacheControl?: string;
  readonly stableWindowSeconds?: number;
}

export interface FileStorage {
  put(input: StoredFileInput): Promise<void>;
  get(key: string): Promise<RetrievedFile | null>;
  /** Streams the object to a local file. Resolves false when it does not exist. */
  downloadToFile(key: string, path: string): Promise<boolean>;
  /** Streams a local file to the object, without holding it in memory. */
  putFile(input: StoredFileFromDisk): Promise<void>;
  delete(key: string): Promise<void>;
  presignPut(key: string, contentType: string, expiresInSeconds?: number): Promise<string>;
  presignGet(key: string, options?: PresignGetOptions): Promise<string>;
  head(key: string): Promise<StoredFileMetadata | null>;
}

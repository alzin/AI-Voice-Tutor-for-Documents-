import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createReadStream, createWriteStream } from "node:fs";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { PreconditionFailedError, UpstreamError } from "@/domain/errors/app-error";
import type {
  FileStorage,
  PresignGetOptions,
  RetrievedFile,
  StoredFileFromDisk,
  StoredFileInput,
  StoredFileMetadata
} from "@/domain/services/file-storage";
import { inlineDisposition } from "@/infrastructure/services/storage/content-disposition";
import type { EnvConfig } from "@/config/env.config";

const DEFAULT_PRESIGN_TTL_SECONDS = 15 * 60;

export class S3FileStorage implements FileStorage {
  private readonly client: S3Client;

  constructor(private readonly config: EnvConfig) {
    this.client = new S3Client({
      region: config.S3_REGION,
      credentials: {
        accessKeyId: config.S3_ACCESS_KEY_ID,
        secretAccessKey: config.S3_SECRET_ACCESS_KEY
      }
    });
  }

  async put(input: StoredFileInput): Promise<void> {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.config.S3_BUCKET,
          Key: input.key,
          Body: input.body,
          ContentType: input.contentType,
          IfMatch: input.ifMatch,
          IfNoneMatch: input.ifNoneMatch
        })
      );
    } catch (error) {
      if (isPreconditionFailure(error)) {
        throw new PreconditionFailedError(
          `The stored file changed concurrently: ${input.key}`
        );
      }
      throw new UpstreamError(
        `Failed to store the document file: ${describe(error)}`
      );
    }
  }

  async presignPut(
    key: string,
    contentType: string,
    expiresInSeconds: number = DEFAULT_PRESIGN_TTL_SECONDS
  ): Promise<string> {
    try {
      return await getSignedUrl(
        this.client,
        new PutObjectCommand({
          Bucket: this.config.S3_BUCKET,
          Key: key,
          ContentType: contentType
        }),
        { expiresIn: expiresInSeconds }
      );
    } catch (error) {
      throw new UpstreamError(`Failed to prepare the upload URL: ${describe(error)}`);
    }
  }

  async head(key: string): Promise<StoredFileMetadata | null> {
    try {
      const response = await this.client.send(
        new HeadObjectCommand({ Bucket: this.config.S3_BUCKET, Key: key })
      );
      return {
        size: response.ContentLength ?? 0,
        contentType: response.ContentType ?? "application/octet-stream"
      };
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw new UpstreamError(`Failed to read the document file: ${describe(error)}`);
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteObjectCommand({ Bucket: this.config.S3_BUCKET, Key: key })
      );
    } catch (error) {
      if (isNotFound(error)) {
        return;
      }
      throw new UpstreamError(
        `Failed to delete the document file: ${describe(error)}`
      );
    }
  }

  async get(key: string): Promise<RetrievedFile | null> {
    try {
      const response = await this.client.send(
        new GetObjectCommand({ Bucket: this.config.S3_BUCKET, Key: key })
      );
      if (!response.Body) {
        return null;
      }
      const body = Buffer.from(
        await response.Body.transformToByteArray()
      );
      return {
        body,
        contentType: response.ContentType ?? "application/octet-stream",
        eTag: response.ETag
      };
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw new UpstreamError(
        `Failed to read the document file: ${describe(error)}`
      );
    }
  }


  async downloadToFile(key: string, path: string): Promise<boolean> {
    try {
      const response = await this.client.send(
        new GetObjectCommand({ Bucket: this.config.S3_BUCKET, Key: key })
      );
      if (!response.Body) {
        return false;
      }
      await pipeline(response.Body as Readable, createWriteStream(path));
      return true;
    } catch (error) {
      if (isNotFound(error)) {
        return false;
      }
      throw new UpstreamError(
        `Failed to read the document file: ${describe(error)}`
      );
    }
  }

  async putFile(input: StoredFileFromDisk): Promise<void> {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.config.S3_BUCKET,
          Key: input.key,
          Body: createReadStream(input.path),
          ContentLength: input.size,
          ContentType: input.contentType
        })
      );
    } catch (error) {
      throw new UpstreamError(
        `Failed to store the document file: ${describe(error)}`
      );
    }
  }

  async presignGet(key: string, options: PresignGetOptions = {}): Promise<string> {
    const ttl = options.expiresInSeconds ?? DEFAULT_PRESIGN_TTL_SECONDS;
    const window = options.stableWindowSeconds ?? 0;

    const signingDate =
      window > 0
        ? new Date(Math.floor(Date.now() / (window * 1000)) * window * 1000)
        : undefined;
    const expiresIn = window > 0 ? ttl + window : ttl;

    try {
      return await getSignedUrl(
        this.client,
        new GetObjectCommand({
          Bucket: this.config.S3_BUCKET,
          Key: key,
          ResponseContentType: options.contentType,
          ResponseCacheControl: options.cacheControl,
          ResponseContentDisposition: options.fileName
            ? inlineDisposition(options.fileName)
            : undefined
        }),
        { expiresIn, signingDate }
      );
    } catch (error) {
      throw new UpstreamError(
        `Failed to prepare the document URL: ${describe(error)}`
      );
    }
  }
}

function isPreconditionFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const name = (error as { name?: string }).name;
  const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata
    ?.httpStatusCode;
  return (
    name === "PreconditionFailed" ||
    name === "ConditionalRequestConflict" ||
    status === 412 ||
    status === 409
  );
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const name = (error as { name?: string }).name;
  const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata
    ?.httpStatusCode;
  return name === "NoSuchKey" || name === "NotFound" || status === 404;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

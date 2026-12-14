import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl as awsGetSignedUrl } from '@aws-sdk/s3-request-presigner';
import { StorageDriver } from '@prisma/client';
import { getEnv } from '../config/env';
import { AppError, NotFoundError, ValidationError } from '../utils/errors';

export interface UploadFileInput {
  folder: string;
  buffer: Buffer;
  mimeType: string;
  extension: string;
  originalName?: string;
  key?: string;
}

export interface UploadedFileMeta {
  driver: StorageDriver;
  key: string;
  size: number;
  mimeType: string;
  extension: string;
  localPath: string | null;
}

export interface StoredFileContent {
  buffer: Buffer;
  contentType?: string;
  size?: number;
}

export interface SignedUrlOptions {
  expiresInSeconds?: number;
  downloadFilename?: string;
  contentType?: string;
  disposition?: 'inline' | 'attachment';
  localFallbackUrl?: string;
}

export interface SignedUrlResult {
  url: string;
  expiresInSeconds: number;
  driver: StorageDriver;
}

export interface S3LikeClient {
  send(command: unknown): Promise<any>;
}

export type S3UrlSigner = (
  client: S3LikeClient,
  command: GetObjectCommand,
  options: { expiresIn: number },
) => Promise<string>;

export interface StorageServiceOptions {
  s3ClientFactory?: (config: RequiredS3Config) => S3LikeClient;
  s3UrlSigner?: S3UrlSigner;
}

export interface RequiredS3Config {
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  signedUrlExpiresSeconds: number;
}

export function getLocalUploadRoot(): string {
  const { UPLOAD_DIR } = getEnv();
  return path.resolve(process.cwd(), UPLOAD_DIR);
}

export function normalizeStorageKey(rawKey: string): string {
  const trimmed = rawKey.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('\0')) {
    throw new ValidationError('Invalid storage key', 'INVALID_STORAGE_KEY');
  }
  const parts = trimmed.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) {
    throw new ValidationError('Invalid storage key', 'INVALID_STORAGE_KEY');
  }
  return parts.join('/');
}

export function extractManagedStorageKey(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed)) {
    return null;
  }
  if (trimmed.startsWith('/uploads/')) {
    return normalizeStorageKey(trimmed.slice('/uploads/'.length));
  }
  return normalizeStorageKey(trimmed);
}

export function isProductionStorageMode(): boolean {
  return getEnv().NODE_ENV === 'production';
}

export function getActiveStorageDriver(): StorageDriver {
  return isProductionStorageMode() ? StorageDriver.S3 : StorageDriver.LOCAL;
}

export function getRequiredS3Config(): RequiredS3Config {
  const env = getEnv();
  const missing: string[] = [];
  if (!env.AWS_REGION) missing.push('AWS_REGION');
  if (!env.AWS_S3_BUCKET) missing.push('AWS_S3_BUCKET');
  if (!env.AWS_ACCESS_KEY_ID) missing.push('AWS_ACCESS_KEY_ID');
  if (!env.AWS_SECRET_ACCESS_KEY) missing.push('AWS_SECRET_ACCESS_KEY');

  if (missing.length > 0) {
    throw new AppError(
      `AWS S3 storage configuration is missing required environment variable(s): ${missing.join(', ')}`,
      500,
      'STORAGE_CONFIGURATION_ERROR',
    );
  }

  return {
    region: env.AWS_REGION!,
    bucket: env.AWS_S3_BUCKET!,
    accessKeyId: env.AWS_ACCESS_KEY_ID!,
    secretAccessKey: env.AWS_SECRET_ACCESS_KEY!,
    signedUrlExpiresSeconds: env.S3_SIGNED_URL_EXPIRES_SECONDS,
  };
}

function defaultS3ClientFactory(config: RequiredS3Config): S3LikeClient {
  return new S3Client({
    region: config.region,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });
}

function defaultS3UrlSigner(
  client: S3LikeClient,
  command: GetObjectCommand,
  options: { expiresIn: number },
): Promise<string> {
  return awsGetSignedUrl(client as S3Client, command, options);
}

function resolveSafeLocalPath(key: string): string {
  const root = getLocalUploadRoot();
  const normalizedKey = normalizeStorageKey(key);
  const resolved = path.resolve(root, normalizedKey);
  const relative = path.relative(root, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new ValidationError('Invalid storage path', 'INVALID_STORAGE_KEY');
  }
  return resolved;
}

function sanitizeDispositionFilename(filename: string): string {
  return filename.replace(/["\\\r\n]/g, '_').trim() || 'download';
}

export class StorageService {
  private s3ClientFactory: (config: RequiredS3Config) => S3LikeClient;
  private s3UrlSigner: S3UrlSigner;
  private cachedClientKey: string | null = null;
  private cachedClient: S3LikeClient | null = null;

  constructor(options: StorageServiceOptions = {}) {
    this.s3ClientFactory = options.s3ClientFactory ?? defaultS3ClientFactory;
    this.s3UrlSigner = options.s3UrlSigner ?? defaultS3UrlSigner;
  }

  public configureForTests(options: StorageServiceOptions): void {
    this.s3ClientFactory = options.s3ClientFactory ?? defaultS3ClientFactory;
    this.s3UrlSigner = options.s3UrlSigner ?? defaultS3UrlSigner;
    this.cachedClient = null;
    this.cachedClientKey = null;
  }

  public resetToDefault(): void {
    this.s3ClientFactory = defaultS3ClientFactory;
    this.s3UrlSigner = defaultS3UrlSigner;
    this.cachedClient = null;
    this.cachedClientKey = null;
  }

  private getS3Client(): { client: S3LikeClient; config: RequiredS3Config } {
    const config = getRequiredS3Config();
    const cacheKey = `${config.region}:${config.bucket}:${config.accessKeyId}`;
    if (!this.cachedClient || this.cachedClientKey !== cacheKey) {
      this.cachedClient = this.s3ClientFactory(config);
      this.cachedClientKey = cacheKey;
    }
    return { client: this.cachedClient, config };
  }

  public async uploadFile(input: UploadFileInput): Promise<UploadedFileMeta> {
    if (!Buffer.isBuffer(input.buffer) || input.buffer.length === 0) {
      throw new ValidationError('Uploaded file buffer cannot be empty', 'EMPTY_FILE');
    }

    const safeExt = input.extension.startsWith('.')
      ? input.extension.toLowerCase()
      : `.${input.extension.toLowerCase()}`;
    const folder = normalizeStorageKey(input.folder);
    const key = input.key
      ? normalizeStorageKey(input.key)
      : `${folder}/${crypto.randomUUID()}${safeExt}`;

    const driver = getActiveStorageDriver();

    if (driver === StorageDriver.S3) {
      const { client, config } = this.getS3Client();
      try {
        await client.send(
          new PutObjectCommand({
            Bucket: config.bucket,
            Key: key,
            Body: input.buffer,
            ContentType: input.mimeType,
            ServerSideEncryption: 'AES256',
          }),
        );
      } catch (err) {
        if (err instanceof AppError) {
          throw err;
        }
        throw new AppError(
          'Failed to upload file to Amazon S3 storage',
          502,
          'STORAGE_UPLOAD_FAILED',
        );
      }

      return {
        driver: StorageDriver.S3,
        key,
        size: input.buffer.length,
        mimeType: input.mimeType,
        extension: safeExt,
        localPath: null,
      };
    }

    const targetPath = resolveSafeLocalPath(key);
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.promises.writeFile(targetPath, input.buffer);

    return {
      driver: StorageDriver.LOCAL,
      key,
      size: input.buffer.length,
      mimeType: input.mimeType,
      extension: safeExt,
      localPath: targetPath,
    };
  }

  public async getFile(
    rawKey: string,
    driverOverride?: StorageDriver,
  ): Promise<StoredFileContent> {
    const key = normalizeStorageKey(rawKey);
    const driver = driverOverride ?? getActiveStorageDriver();

    if (driver === StorageDriver.S3) {
      const { client, config } = this.getS3Client();
      try {
        const result = await client.send(
          new GetObjectCommand({
            Bucket: config.bucket,
            Key: key,
          }),
        );

        if (!result?.Body) {
          throw new NotFoundError('File not found in S3 storage', 'FILE_NOT_FOUND');
        }

        let buffer: Buffer;
        if (typeof result.Body.transformToByteArray === 'function') {
          const bytes = await result.Body.transformToByteArray();
          buffer = Buffer.from(bytes);
        } else if (Buffer.isBuffer(result.Body)) {
          buffer = result.Body;
        } else if (result.Body instanceof Uint8Array) {
          buffer = Buffer.from(result.Body);
        } else {
          const chunks: Buffer[] = [];
          for await (const chunk of result.Body as AsyncIterable<Uint8Array>) {
            chunks.push(Buffer.from(chunk));
          }
          buffer = Buffer.concat(chunks);
        }

        return {
          buffer,
          contentType: typeof result.ContentType === 'string' ? result.ContentType : undefined,
          size: typeof result.ContentLength === 'number' ? result.ContentLength : buffer.length,
        };
      } catch (err: any) {
        if (err instanceof AppError) {
          throw err;
        }
        const status = err?.$metadata?.httpStatusCode;
        const name = err?.name ?? err?.Code;
        if (status === 404 || name === 'NoSuchKey' || name === 'NotFound') {
          throw new NotFoundError('File not found in S3 storage', 'FILE_NOT_FOUND');
        }
        throw new AppError(
          'Failed to retrieve file from Amazon S3 storage',
          502,
          'STORAGE_READ_FAILED',
        );
      }
    }

    const targetPath = resolveSafeLocalPath(key);
    try {
      const buffer = await fs.promises.readFile(targetPath);
      return {
        buffer,
        size: buffer.length,
      };
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        throw new NotFoundError('File not found in local storage', 'FILE_NOT_FOUND');
      }
      throw new AppError('Failed to read file from local storage', 500, 'STORAGE_READ_FAILED');
    }
  }

  public async getSignedUrl(
    rawKey: string,
    options: SignedUrlOptions = {},
    driverOverride?: StorageDriver,
  ): Promise<SignedUrlResult> {
    const key = normalizeStorageKey(rawKey);
    const driver = driverOverride ?? getActiveStorageDriver();
    const defaultExpires = getEnv().S3_SIGNED_URL_EXPIRES_SECONDS;
    const expiresInSeconds = Math.max(
      30,
      Math.min(3600, options.expiresInSeconds ?? defaultExpires),
    );

    if (driver === StorageDriver.S3) {
      const { client, config } = this.getS3Client();
      const dispositionType = options.disposition ?? 'attachment';
      const contentDisposition = options.downloadFilename
        ? `${dispositionType}; filename="${sanitizeDispositionFilename(options.downloadFilename)}"`
        : undefined;

      try {
        const command = new GetObjectCommand({
          Bucket: config.bucket,
          Key: key,
          ...(contentDisposition ? { ResponseContentDisposition: contentDisposition } : {}),
          ...(options.contentType ? { ResponseContentType: options.contentType } : {}),
        });
        const url = await this.s3UrlSigner(client, command, {
          expiresIn: expiresInSeconds,
        });
        return {
          url,
          expiresInSeconds,
          driver: StorageDriver.S3,
        };
      } catch (err) {
        if (err instanceof AppError) {
          throw err;
        }
        throw new AppError(
          'Failed to generate presigned URL from Amazon S3',
          502,
          'STORAGE_SIGNED_URL_FAILED',
        );
      }
    }

    const targetPath = resolveSafeLocalPath(key);
    if (!fs.existsSync(targetPath)) {
      throw new NotFoundError('File not found in local storage', 'FILE_NOT_FOUND');
    }

    return {
      url: options.localFallbackUrl ?? `/uploads/${key}`,
      expiresInSeconds,
      driver: StorageDriver.LOCAL,
    };
  }

  public async deleteFile(rawKey: string, driverOverride?: StorageDriver): Promise<void> {
    const key = normalizeStorageKey(rawKey);
    const driver = driverOverride ?? getActiveStorageDriver();

    if (driver === StorageDriver.S3) {
      const { client, config } = this.getS3Client();
      try {
        await client.send(
          new DeleteObjectCommand({
            Bucket: config.bucket,
            Key: key,
          }),
        );
      } catch (err) {
        if (err instanceof AppError) {
          throw err;
        }
        throw new AppError(
          'Failed to delete file from Amazon S3 storage',
          502,
          'STORAGE_DELETE_FAILED',
        );
      }
      return;
    }

    const targetPath = resolveSafeLocalPath(key);
    try {
      await fs.promises.unlink(targetPath);
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        throw new AppError('Failed to delete file from local storage', 500, 'STORAGE_DELETE_FAILED');
      }
    }
  }

  public async replaceFile(
    oldRawKey: string | null | undefined,
    input: UploadFileInput,
    oldDriverOverride?: StorageDriver,
  ): Promise<UploadedFileMeta> {
    const uploaded = await this.uploadFile(input);
    const oldKey = extractManagedStorageKey(oldRawKey);
    if (oldKey && oldKey !== uploaded.key) {
      try {
        await this.deleteFile(oldKey, oldDriverOverride);
      } catch {
        // Best-effort cleanup of old file after successful replacement upload
      }
    }
    return uploaded;
  }
}

export const storageService = new StorageService();

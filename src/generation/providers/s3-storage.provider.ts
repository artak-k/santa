import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { StorageProvider } from './storage.provider';

export class StorageError extends Error {
  constructor(
    public readonly code: string,
    public readonly retryable: boolean,
  ) {
    super(`Storage failed: ${code}`);
    this.name = 'StorageError';
  }
}

export interface S3Options {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Injectable for tests. */
  client?: Pick<S3Client, 'send'>;
}

/** S3-compatible storage (Cloudflare R2, MinIO, AWS). Keys are never logged. */
export class S3StorageProvider implements StorageProvider {
  readonly name = 's3';
  private readonly client: Pick<S3Client, 'send'>;
  private readonly signer: S3Client;

  constructor(private readonly o: S3Options) {
    this.signer = new S3Client({
      endpoint: o.endpoint,
      region: o.region,
      forcePathStyle: true, // required by MinIO, fine for R2
      credentials: { accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey },
    });
    this.client = o.client ?? this.signer;
  }

  private wrap(err: unknown): StorageError {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    const status = e.$metadata?.httpStatusCode;
    // 4xx (except throttling/timeouts) are configuration or permission problems: retrying will not help.
    const retryable = !status || status >= 500 || status === 429 || status === 408;
    return new StorageError(e.name ?? 'S3_ERROR', retryable);
  }

  async put(key: string, body: Buffer, contentType: string) {
    try {
      await this.client.send(new PutObjectCommand({ Bucket: this.o.bucket, Key: key, Body: body, ContentType: contentType }));
    } catch (e) {
      throw this.wrap(e);
    }
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.o.bucket, Key: key }));
      const bytes = await res.Body?.transformToByteArray();
      return bytes ? Buffer.from(bytes) : null;
    } catch (e) {
      const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) return null;
      throw this.wrap(e);
    }
  }

  async signedUrl(key: string, ttlSeconds: number) {
    return getSignedUrl(this.signer, new GetObjectCommand({ Bucket: this.o.bucket, Key: key }), { expiresIn: ttlSeconds });
  }

  async delete(key: string) {
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.o.bucket, Key: key }));
    } catch (e) {
      throw this.wrap(e);
    }
  }
}

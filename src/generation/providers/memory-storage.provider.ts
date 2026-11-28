import { Injectable } from '@nestjs/common';
import { StorageProvider } from './storage.provider';

@Injectable()
export class MemoryStorageProvider implements StorageProvider {
  readonly name = 'memory';
  private readonly files = new Map<string, { body: Buffer; contentType: string }>();
  async put(key: string, body: Buffer, contentType: string) {
    this.files.set(key, { body, contentType });
  }
  async get(key: string) {
    return this.files.get(key)?.body ?? null;
  }
  async signedUrl(key: string, ttlSeconds: number) {
    return `memory://${key}?ttl=${ttlSeconds}`;
  }
  async delete(key: string) {
    this.files.delete(key);
  }
}

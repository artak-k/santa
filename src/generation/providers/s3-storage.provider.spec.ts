import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { S3StorageProvider } from './s3-storage.provider';

const make = (send: jest.Mock) => new S3StorageProvider({ endpoint: 'http://localhost:9000', region: 'us-east-1', bucket: 'media', accessKeyId: 'AK', secretAccessKey: 'SK', client: { send } as any });
const httpError = (name: string, status: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

describe('S3StorageProvider', () => {
  it('put sends the object with its content type', async () => {
    const send = jest.fn(async (_c: unknown) => ({}));
    await make(send).put('orders/1/video.mp4', Buffer.from('abc'), 'video/mp4');
    const cmd = send.mock.calls[0][0] as PutObjectCommand;
    expect(cmd).toBeInstanceOf(PutObjectCommand);
    expect(cmd.input).toMatchObject({ Bucket: 'media', Key: 'orders/1/video.mp4', ContentType: 'video/mp4' });
  });

  it('get returns the bytes; a missing object is null (not an error)', async () => {
    const send = jest.fn().mockResolvedValueOnce({ Body: { transformToByteArray: async () => new Uint8Array([1, 2, 3]) } }).mockRejectedValueOnce(httpError('NoSuchKey', 404)).mockRejectedValueOnce(httpError('NotFound', 404));
    const s = make(send);
    expect(await s.get('k')).toEqual(Buffer.from([1, 2, 3]));
    expect((send.mock.calls[0][0] as GetObjectCommand).input).toMatchObject({ Bucket: 'media', Key: 'k' });
    expect(await s.get('missing')).toBeNull();
    expect(await s.get('missing2')).toBeNull();
  });

  it.each([[500, true], [503, true], [429, true], [408, true], [403, false], [400, false]])('HTTP %i is retryable=%s', async (status, retryable) => {
    const s = make(jest.fn().mockRejectedValue(httpError('Boom', status)));
    await expect(s.put('k', Buffer.from('x'), 'a/b')).rejects.toMatchObject({ name: 'StorageError', retryable });
    await expect(s.get('k')).rejects.toMatchObject({ retryable });
    await expect(s.delete('k')).rejects.toMatchObject({ retryable });
  });

  it('a network error with no status is retryable', async () => {
    await expect(make(jest.fn().mockRejectedValue(new Error('ECONNRESET'))).put('k', Buffer.from('x'), 'a/b')).rejects.toMatchObject({ retryable: true });
  });

  it('delete sends a DeleteObject for the key', async () => {
    const send = jest.fn(async (_c: unknown) => ({}));
    await make(send).delete('orders/1/voice.mp3');
    expect((send.mock.calls[0][0] as DeleteObjectCommand).input).toMatchObject({ Bucket: 'media', Key: 'orders/1/voice.mp3' });
  });

  it('signedUrl produces a time-limited path-style URL (offline) and never leaks the secret key', async () => {
    const url = await make(jest.fn()).signedUrl('orders/1/video.mp4', 600);
    expect(url).toContain('http://localhost:9000/media/orders/1/video.mp4');
    expect(url).toContain('X-Amz-Expires=600');
    expect(url).toContain('X-Amz-Signature=');
    expect(url).not.toContain('SK');
  });

  it('error messages carry only a code, never keys', async () => {
    const err = await make(jest.fn().mockRejectedValue(httpError('AccessDenied', 403))).put('orders/secret-key/x', Buffer.from('x'), 'a/b').catch((e) => e);
    expect(err.message).not.toContain('secret-key');
  });
});

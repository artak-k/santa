import { ElevenLabsTts, classifyElevenLabsStatus } from './elevenlabs-tts.provider';
import { TtsError } from './tts.provider';

const make = (fetchImpl: any) =>
  new ElevenLabsTts({ apiKey: 'k', voiceId: 'v1', modelId: 'm1', languageCode: 'hy', fetchImpl, timeoutMs: 50 });
const audioRes = (status = 200, bytes = 10) => new Response(status === 200 ? new Uint8Array(bytes) : 'err', { status });

describe('ElevenLabsTts', () => {
  it('sends the right request and returns audio', async () => {
    const fetchImpl = jest.fn(async () => audioRes());
    const r = await make(fetchImpl).synthesize({ text: 'Բարև' });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/v1/text-to-speech/v1?output_format=mp3_44100_128');
    expect((init.headers as any)['xi-api-key']).toBe('k');
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ text: 'Բարև', model_id: 'm1', language_code: 'hy' });
    expect(r.mimeType).toBe('audio/mpeg');
    expect(r.characters).toBe(4);
  });

  it.each([[429, 'RATE_LIMITED', true], [500, 'PROVIDER_UNAVAILABLE', true], [503, 'PROVIDER_UNAVAILABLE', true], [400, 'INVALID_REQUEST', false], [422, 'INVALID_REQUEST', false], [401, 'AUTH', false], [402, 'QUOTA', false]])(
    'HTTP %i -> %s (retryable=%s)',
    async (status, code, retryable) => {
      const err = await make(async () => audioRes(status as number)).synthesize({ text: 'x' }).catch((e) => e);
      expect(err).toBeInstanceOf(TtsError);
      expect(err.code).toBe(code);
      expect(err.retryable).toBe(retryable);
    },
  );

  it('omits language_code unless configured (some models reject it)', async () => {
    const fetchImpl = jest.fn(async () => audioRes());
    const t = new ElevenLabsTts({ apiKey: 'k', voiceId: 'v1', modelId: 'm1', fetchImpl: fetchImpl as any });
    await t.synthesize({ text: 'x' });
    expect(JSON.parse((fetchImpl.mock.calls[0] as any)[1].body)).not.toHaveProperty('language_code');
    await t.synthesize({ text: 'x', languageCode: 'hy' });
    expect(JSON.parse((fetchImpl.mock.calls[1] as any)[1].body).language_code).toBe('hy');
  });

  it('treats network failures and timeouts as retryable', async () => {
    const net = await make(async () => { throw new TypeError('fetch failed'); }).synthesize({ text: 'x' }).catch((e) => e);
    expect(net).toMatchObject({ code: 'NETWORK', retryable: true });

    const slow = (_u: string, init: RequestInit) =>
      new Promise((_res, rej) => init.signal!.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    const timeout = await make(slow).synthesize({ text: 'x' }).catch((e) => e);
    expect(timeout).toMatchObject({ code: 'TIMEOUT', retryable: true });
  });

  it('treats empty audio as retryable', async () => {
    const err = await make(async () => audioRes(200, 0)).synthesize({ text: 'x' }).catch((e) => e);
    expect(err.retryable).toBe(true);
  });

  it('never leaks the script text in error messages', async () => {
    const secret = 'ԳԱՂՏՆԻ-ՏԵՔՍՏ';
    const err = await make(async () => audioRes(500)).synthesize({ text: secret }).catch((e) => e);
    expect(err.message).not.toContain(secret);
  });

  it('classifies statuses', () => {
    expect(classifyElevenLabsStatus(404)).toBe('INVALID_REQUEST');
  });
});

import { validateEnv } from './env.schema';

const base = { NODE_ENV: 'test' };

describe('env validation', () => {
  it('applies defaults', () => {
    const c = validateEnv(base);
    expect(c.PRICE_STARS).toBe(330);
    expect(c.CHARACTER).toBe('dzmer_pap');
    expect(c.USE_MOCK_PROVIDERS).toBe(true);
    expect(c.ELEVENLABS_LANGUAGE_CODE).toBeUndefined();
    expect(c.ELEVENLABS_MODEL_ID).toBe('eleven_v3');
    expect(c.ADMIN_TELEGRAM_IDS).toEqual([]);
  });

  it('treats blank values (as in .env.example) as unset', () => {
    const c = validateEnv({ ...base, PRICE_STARS: '', MAX_SCRIPT_CHARS: '  ', ELEVENLABS_API_KEY: '' });
    expect(c.PRICE_STARS).toBe(330);
    expect(c.MAX_SCRIPT_CHARS).toBe(600);
  });

  it('parses admin IDs and rejects non-numeric ones (no usernames)', () => {
    expect(validateEnv({ ...base, ADMIN_TELEGRAM_IDS: '123, 456' }).ADMIN_TELEGRAM_IDS).toEqual(['123', '456']);
    expect(() => validateEnv({ ...base, ADMIN_TELEGRAM_IDS: '@alice' })).toThrow(/numeric/);
  });

  it('requires DB and Redis outside tests', () => {
    expect(() => validateEnv({ NODE_ENV: 'development' })).toThrow(/DATABASE_URL/);
  });

  it('forbids mock providers in production and requires secrets', () => {
    const prod = { NODE_ENV: 'production', DATABASE_URL: 'postgres://x', REDIS_URL: 'redis://x', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_WEBHOOK_SECRET: 'secret-0123456789abcdef' };
    expect(() => validateEnv({ ...prod, USE_MOCK_PROVIDERS: 'true' })).toThrow(/mock providers/);
    expect(() => validateEnv({ ...prod, USE_MOCK_PROVIDERS: 'false' })).toThrow(/ELEVENLABS_API_KEY/);
  });

  it('rejects invalid numbers', () => {
    expect(() => validateEnv({ ...base, PRICE_STARS: '-5' })).toThrow();
    expect(() => validateEnv({ ...base, PRICE_STARS: 'abc' })).toThrow();
  });

  describe('providers (Phase 5)', () => {
    const { resolveProviders } = require('./env.schema');
    it('each provider follows USE_MOCK_PROVIDERS unless set explicitly', () => {
      expect(resolveProviders(validateEnv({ NODE_ENV: 'test' }))).toEqual({ tts: 'mock', renderer: 'mock', storage: 'memory' });
      expect(resolveProviders(validateEnv({ NODE_ENV: 'test', USE_MOCK_PROVIDERS: 'false', ELEVENLABS_API_KEY: 'k', ELEVENLABS_VOICE_ID: 'v', S3_ENDPOINT: 'http://x', S3_BUCKET: 'b', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 's' }))).toEqual({ tts: 'elevenlabs', renderer: 'ffmpeg', storage: 's3' });
      expect(resolveProviders(validateEnv({ NODE_ENV: 'test', TTS_PROVIDER: 'elevenlabs', ELEVENLABS_API_KEY: 'k', ELEVENLABS_VOICE_ID: 'v', RENDERER: 'ffmpeg' }))).toEqual({ tts: 'elevenlabs', renderer: 'ffmpeg', storage: 'memory' });
    });
    it('real voice with mock everything else is a valid local setup and needs only the ElevenLabs credentials', () => {
      expect(() => validateEnv({ NODE_ENV: 'test', TTS_PROVIDER: 'elevenlabs' })).toThrow(/ELEVENLABS_API_KEY/);
      expect(() => validateEnv({ NODE_ENV: 'test', TTS_PROVIDER: 'elevenlabs', ELEVENLABS_API_KEY: 'k', ELEVENLABS_VOICE_ID: 'v' })).not.toThrow();
    });
    it('S3 settings are required only when S3 storage is used', () => {
      expect(() => validateEnv({ NODE_ENV: 'test', STORAGE_PROVIDER: 's3' })).toThrow(/S3_BUCKET/);
      expect(() => validateEnv({ NODE_ENV: 'test' })).not.toThrow();
    });
    it('production refuses mock/memory providers', () => {
      const prod = { NODE_ENV: 'production', DATABASE_URL: 'postgres://x', REDIS_URL: 'redis://x', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_WEBHOOK_SECRET: 'secret-0123456789abcdef', SCRIPT_AI_API_KEY: 'k', USE_MOCK_PROVIDERS: 'false', ELEVENLABS_API_KEY: 'k', ELEVENLABS_VOICE_ID: 'v', S3_ENDPOINT: 'http://x', S3_BUCKET: 'b', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 's' };
      expect(() => validateEnv(prod)).not.toThrow();
      expect(() => validateEnv({ ...prod, STORAGE_PROVIDER: 'memory' })).toThrow(/not allowed in production/);
      expect(() => validateEnv({ ...prod, TTS_PROVIDER: 'mock' })).toThrow(/not allowed in production/);
    });
    it('video defaults are sane', () => {
      const c = validateEnv({ NODE_ENV: 'test' });
      expect(c).toMatchObject({ WORKER_CONCURRENCY: 2, TELEGRAM_MAX_UPLOAD_MB: 48, MAX_VIDEO_SECONDS: 90, FFMPEG_PATH: 'ffmpeg' });
      expect(() => validateEnv({ NODE_ENV: 'test', WORKER_CONCURRENCY: '0' })).toThrow();
    });
  });

  describe('webhook secret', () => {
    it.each(['short', 'has spaces in it 1234', 'bad/chars/in/secret1234', 'a'.repeat(257)])('rejects %p', (secret) => {
      expect(() => validateEnv({ NODE_ENV: 'test', TELEGRAM_WEBHOOK_SECRET: secret })).toThrow(/WEBHOOK_SECRET/);
    });
    it('accepts a strong one, and an absent one in polling mode', () => {
      expect(() => validateEnv({ NODE_ENV: 'test', TELEGRAM_WEBHOOK_SECRET: 'Abc_def-0123456789xyz' })).not.toThrow();
      expect(() => validateEnv({ NODE_ENV: 'test' })).not.toThrow();
    });
  });

  it('.env.example is valid as shipped (blank values mean "unset") and lists every variable the schema knows', () => {
    const { parse } = require('dotenv');
    const { readFileSync } = require('fs');
    const example = parse(readFileSync('.env.example', 'utf8')) as Record<string, string>;
    expect(() => validateEnv({ ...example, NODE_ENV: 'test' })).not.toThrow();
    const { envSchema } = require('./env.schema');
    const known = Object.keys((envSchema as any).shape);
    const optionalInExample = new Set(['PORT', 'LOG_LEVEL', 'DEFAULT_LOCALE']);
    const missing = known.filter((k) => !(k in example) && !optionalInExample.has(k));
    expect(missing).toEqual([]);
  });
});

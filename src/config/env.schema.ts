import { z } from 'zod';

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const num = (def: number) => z.preprocess(emptyToUndefined, z.coerce.number().default(def));
const bool = (def: boolean) =>
  z.preprocess(
    emptyToUndefined,
    z
      .enum(['true', 'false'])
      .default(def ? 'true' : 'false')
      .transform((v) => v === 'true'),
  );
const opt = z.preprocess(emptyToUndefined, z.string().optional());

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: num(3000),
    LOG_LEVEL: z.string().default('info'),

    TELEGRAM_BOT_TOKEN: opt,
    // Telegram allows A-Z a-z 0-9 _ - (1-256 chars). We require 16+ so it cannot be guessed.
    TELEGRAM_WEBHOOK_SECRET: z.preprocess(emptyToUndefined, z.string().regex(/^[A-Za-z0-9_-]{16,256}$/, 'must be 16-256 characters of A-Z a-z 0-9 _ -').optional()),
    TELEGRAM_ENVIRONMENT: z.preprocess(emptyToUndefined, z.enum(['prod', 'test']).default('prod')),
    TELEGRAM_MODE: z.preprocess(emptyToUndefined, z.enum(['polling', 'webhook']).default('polling')),
    PUBLIC_BASE_URL: opt,
    ADMIN_TELEGRAM_IDS: opt
      .transform((v) =>
        (v ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.string().regex(/^\d+$/, 'must be numeric Telegram user IDs'))),

    CHARACTER: z.enum(['dzmer_pap', 'santa']).default('dzmer_pap'),
    DEFAULT_LOCALE: z.string().default('hy'),
    PRICE_STARS: num(330).pipe(z.number().int().positive()),
    MAX_SCRIPT_CHARS: num(600).pipe(z.number().int().positive()),
    TARGET_DURATION_SECONDS: num(25).pipe(z.number().positive()),
    TARGET_WORDS: num(55).pipe(z.number().int().positive()),
    MAX_REGENERATIONS: num(3).pipe(z.number().int().min(0)),
    PREVIEW_DAILY_CAP: num(3).pipe(z.number().int().min(0)),
    // Free generations one admin may start per day. 0 = unlimited.
    ADMIN_DAILY_COMP_CAP: num(50).pipe(z.number().int().min(0)),
    // true: admins never pay. Set false to test the real payment flow with an admin account.
    ADMIN_FREE_GENERATION: bool(true),
    JOB_MAX_ATTEMPTS: num(3).pipe(z.number().int().min(1)),
    // First retry delay; doubles each attempt.
    JOB_BACKOFF_MS: num(5000).pipe(z.number().int().min(10)),
    MEDIA_RETENTION_DAYS: num(14).pipe(z.number().int().positive()),
    ORDER_TEXT_RETENTION_DAYS: num(30).pipe(z.number().int().positive()),
    SUPPORT_RESPONSE_HOURS: num(24).pipe(z.number().int().positive()),
    INVOICE_TTL_MINUTES: num(1440).pipe(z.number().int().positive()),
    REFUND_MAX_ATTEMPTS: num(5).pipe(z.number().int().positive()),
    // Unfinished drafts nobody touched for this long become EXPIRED (and their text is then scrubbed).
    DRAFT_TTL_HOURS: num(168).pipe(z.number().int().positive()),
    RETENTION_SWEEP_MINUTES: num(15).pipe(z.number().int().positive()),
    READY_ESTIMATE_MINUTES: num(5).pipe(z.number().int().positive()),
    DETAILS_MAX_CHARS: num(200).pipe(z.number().int().positive()),
    RATE_LIMIT_MAX: num(20).pipe(z.number().int().positive()),
    RATE_LIMIT_WINDOW_SECONDS: num(60).pipe(z.number().int().positive()),

    DATABASE_URL: opt,
    REDIS_URL: opt,

    ELEVENLABS_API_KEY: opt,
    ELEVENLABS_VOICE_ID: opt,
    ELEVENLABS_MODEL_ID: z.preprocess(emptyToUndefined, z.string().default('eleven_v3')),
    // Optional. Only some models (e.g. Flash/Turbo v2.5) accept a language code; others reject it with an error.
    ELEVENLABS_LANGUAGE_CODE: opt,

    SCRIPT_AI_PROVIDER: z.preprocess(emptyToUndefined, z.enum(['anthropic']).default('anthropic')),
    SCRIPT_AI_API_KEY: opt,
    SCRIPT_AI_MODEL: z.preprocess(emptyToUndefined, z.string().default('claude-sonnet-5-5')),

    TTS_PROVIDER: z.preprocess(emptyToUndefined, z.enum(['auto', 'mock', 'elevenlabs']).default('auto')),
    RENDERER: z.preprocess(emptyToUndefined, z.enum(['auto', 'mock', 'ffmpeg']).default('auto')),
    STORAGE_PROVIDER: z.preprocess(emptyToUndefined, z.enum(['auto', 'memory', 's3']).default('auto')),
    WORKER_ENABLED: bool(true),
    WORKER_CONCURRENCY: num(2).pipe(z.number().int().min(1).max(16)),
    FFMPEG_PATH: z.preprocess(emptyToUndefined, z.string().default('ffmpeg')),
    FFPROBE_PATH: z.preprocess(emptyToUndefined, z.string().default('ffprobe')),
    FFMPEG_TIMEOUT_SECONDS: num(180).pipe(z.number().int().positive()),
    MAX_VIDEO_SECONDS: num(90).pipe(z.number().int().positive()),
    TELEGRAM_MAX_UPLOAD_MB: num(48).pipe(z.number().positive()),
    VIDEO_FONT_FILE: z.preprocess(emptyToUndefined, z.string().default('/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf')),
    S3_REGION: z.preprocess(emptyToUndefined, z.string().default('us-east-1')),
    S3_ENDPOINT: opt,
    S3_BUCKET: opt,
    S3_ACCESS_KEY: opt,
    S3_SECRET_KEY: opt,

    TEMPLATES_MANIFEST_PATH: z.preprocess(emptyToUndefined, z.string().default('templates/manifest.json')),
    USE_MOCK_PROVIDERS: bool(true),
  })
  .superRefine((env, ctx) => {
    const need = (key: keyof typeof env) => {
      if (!env[key]) ctx.addIssue({ code: 'custom', path: [key], message: `${String(key)} is required` });
    };
    if (env.NODE_ENV !== 'test') {
      need('DATABASE_URL');
      need('REDIS_URL');
    }
    if (env.TELEGRAM_MODE === 'webhook') {
      need('TELEGRAM_BOT_TOKEN');
      need('TELEGRAM_WEBHOOK_SECRET');
      need('PUBLIC_BASE_URL');
    }
    if (env.NODE_ENV === 'production') {
      need('TELEGRAM_BOT_TOKEN');
      need('TELEGRAM_WEBHOOK_SECRET');
      need('SCRIPT_AI_API_KEY');
      if (env.USE_MOCK_PROVIDERS) {
        ctx.addIssue({ code: 'custom', path: ['USE_MOCK_PROVIDERS'], message: 'mock providers must be disabled in production' });
      }
    }
    const p = resolveProviders(env);
    if (p.tts === 'elevenlabs') {
      need('ELEVENLABS_API_KEY');
      need('ELEVENLABS_VOICE_ID');
    }
    if (p.storage === 's3') {
      need('S3_ENDPOINT');
      need('S3_BUCKET');
      need('S3_ACCESS_KEY');
      need('S3_SECRET_KEY');
    }
    if (env.NODE_ENV === 'production' && (p.tts === 'mock' || p.renderer === 'mock' || p.storage === 'memory')) {
      ctx.addIssue({ code: 'custom', path: ['TTS_PROVIDER'], message: 'mock/memory providers are not allowed in production' });
    }
  });

export type AppConfig = z.infer<typeof envSchema>;

/** Each provider follows USE_MOCK_PROVIDERS unless it is set explicitly (so you can mix: real voice, memory storage). */
export function resolveProviders(env: { USE_MOCK_PROVIDERS: boolean; TTS_PROVIDER: string; RENDERER: string; STORAGE_PROVIDER: string }) {
  const mock = env.USE_MOCK_PROVIDERS;
  return {
    tts: env.TTS_PROVIDER !== 'auto' ? env.TTS_PROVIDER : mock ? 'mock' : 'elevenlabs',
    renderer: env.RENDERER !== 'auto' ? env.RENDERER : mock ? 'mock' : 'ffmpeg',
    storage: env.STORAGE_PROVIDER !== 'auto' ? env.STORAGE_PROVIDER : mock ? 'memory' : 's3',
  } as { tts: 'mock' | 'elevenlabs'; renderer: 'mock' | 'ffmpeg'; storage: 'memory' | 's3' };
}

export function validateEnv(raw: Record<string, unknown>): AppConfig {
  const parsed = envSchema.safeParse(raw);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${lines.join('\n')}`);
  }
  return parsed.data;
}

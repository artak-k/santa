import type { Params } from 'nestjs-pino';

/** Paths that must never reach logs: message text, scripts, tokens, payment payloads, signed URLs. */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers["x-telegram-bot-api-secret-token"]',
  'req.headers.cookie',
  'req.body',
  '*.text',
  '*.script',
  '*.childName',
  '*.details',
  '*.pronunciation',
  '*.invoice_payload',
  '*.payload',
  '*.signedUrl',
  '*.url',
  '*.token',
  '*.apiKey',
  '*.secret',
];

export function loggerOptions(): NonNullable<Params['pinoHttp']> {
  return {
    level: process.env.LOG_LEVEL ?? 'info',
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    autoLogging: { ignore: (req) => req.url === '/health' },
    serializers: {
      req: (req) => ({ id: req.id, method: req.method, url: String(req.url).split('?')[0] }),
      res: (res) => ({ statusCode: res.statusCode }),
    },
  };
}

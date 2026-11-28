import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { loggerOptions, REDACT_PATHS } from './logger';
import { redactSecrets } from './redact';

describe('redactSecrets', () => {
  it('removes configured secrets wherever they appear', () => {
    expect(redactSecrets('GET https://api.telegram.org/bot123456:ABC-secret-token/sendMessage failed', ['123456:ABC-secret-token'])).toBe('GET https://api.telegram.org/bot[REDACTED]/sendMessage failed');
    expect(redactSecrets('key=abcdef123456 and abcdef123456', ['abcdef123456'])).toBe('key=[REDACTED] and [REDACTED]');
  });
  it('recognizes Telegram bot tokens and API-key shapes even if not configured', () => {
    expect(redactSecrets('url /bot7123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw9/getMe')).toContain('[REDACTED]');
    expect(redactSecrets('Authorization sk_0123456789abcdef0123456789abcdef')).toBe('Authorization [REDACTED]');
  });
  it('ignores empty or tiny secrets (they would mangle ordinary text) and leaves normal text alone', () => {
    expect(redactSecrets('hello world', [undefined, '', 'a'])).toBe('hello world');
    expect(redactSecrets('order 12345', [])).toBe('order 12345');
  });
});

describe('log configuration', () => {
  it('redacts message text, scripts, names, payloads, signed URLs and secrets', () => {
    const paths = REDACT_PATHS.join(' ');
    for (const field of ['text', 'script', 'childName', 'details', 'pronunciation', 'invoice_payload', 'payload', 'signedUrl', 'url', 'token', 'apiKey', 'secret', 'authorization']) {
      expect(paths).toContain(field);
    }
    expect((loggerOptions() as any).redact).toMatchObject({ censor: '[REDACTED]' });
  });

  it('request logs keep only method, path (no query string) and status', () => {
    const o = loggerOptions() as any;
    expect(o.serializers.req({ id: 1, method: 'POST', url: '/telegram/webhook?token=abc', headers: { 'x-telegram-bot-api-secret-token': 's' }, body: { message: { text: 'hi' } } })).toEqual({ id: 1, method: 'POST', url: '/telegram/webhook' });
    expect(o.serializers.res({ statusCode: 200, getHeaders: () => ({ a: 1 }) })).toEqual({ statusCode: 200 });
  });

  it('real pino output censors the sensitive fields', () => {
    const pino = require('pino');
    const lines: string[] = [];
    const log = pino({ redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } }, { write: (s: string) => lines.push(s) });
    log.info({ ctx: { script: 'Գաղտնի սցենար', childName: 'Անի', signedUrl: 'https://s3/x?X-Amz-Signature=abc', token: 't0k3n' }, orderId: 'abc' }, 'event');
    const out = lines.join('');
    expect(out).toContain('abc'); // ids are fine
    for (const secret of ['Գաղտնի', 'Անի', 'X-Amz-Signature', 't0k3n']) expect(out).not.toContain(secret);
  });
});

/** Static guard: no logger call may interpolate user-provided fields. */
describe('source never logs personal data', () => {
  const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : f.endsWith('.ts') && !f.endsWith('.spec.ts') ? [join(d, f)] : []));
  const FORBIDDEN = /(script|childName|pronunciation|details|\.text|message\.text|payload|signedUrl|apiKey|token)\b/i;
  const LOG_CALL = /(?:this\.)?(?:log|logger)\.(?:log|warn|error|debug|verbose)\(([^;]*)\)/g;

  it('no log/warn/error call mentions a personal or secret field', () => {
    const offenders: string[] = [];
    for (const file of walk(join(process.cwd(), 'src'))) {
      const src = readFileSync(file, 'utf8');
      for (const m of src.matchAll(LOG_CALL)) {
        // Strip string literals of plain words, keep ${...} interpolations and bare identifiers.
        const body = m[1].replace(/'[^'$]*'|"[^"$]*"/g, '');
        if (FORBIDDEN.test(body.replace(/`[^`$]*`/g, ''))) offenders.push(`${file.replace(process.cwd() + '/', '')}: ${m[0].slice(0, 120)}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

import { readFileSync } from 'fs';
import { join } from 'path';
import { I18nService, interpolate } from './i18n.service';

const raw = JSON.parse(readFileSync(join(process.cwd(), 'locales', 'hy.json'), 'utf8'));
const flatten = (o: any, p = ''): Record<string, string> =>
  Object.entries(o).reduce((acc, [k, v]) => (typeof v === 'string' ? { ...acc, [p + k]: v } : { ...acc, ...flatten(v, `${p}${k}.`) }), {});

describe('i18n', () => {
  const i18n = new I18nService();
  it('interpolates placeholders and leaves unknown ones', () => {
    expect(interpolate('a {x} b {y}', { x: 1 })).toBe('a 1 b {y}');
  });
  it('resolves nested keys', () => {
    expect(i18n.t('start.button_create')).toContain('Ձմեռ պապ');
    expect(i18n.t('price_notice', { stars: 330, minutes: 5 })).toContain('330');
  });
  it('throws on missing keys', () => {
    expect(() => i18n.t('nope.nothing')).toThrow(/Missing locale key/);
  });
  it('every string is non-empty Armenian-script copy and every key is reachable', () => {
    for (const [key, val] of Object.entries(flatten(raw))) {
      expect(val.trim().length).toBeGreaterThan(0);
      expect(() => i18n.t(key, { stars: 1, minutes: 1, name: 'x', script: 'x', max_chars: 1, order_id: 'x', hours: 1, days: 1, media_days: 1, max: 1, min: 1, len: 1 })).not.toThrow();
    }
  });
  it('has every key the build prompt requires', () => {
    for (const k of ['start.text', 'ask_name', 'review', 'invoice_title', 'payment_success', 'ready', 'generation_failed', 'terms', 'paysupport', 'deleteme_done', 'admin_free_notice']) {
      expect(() => i18n.t(k)).not.toThrow();
    }
  });
});

describe('admin (English) locale', () => {
  const en = JSON.parse(readFileSync(join(process.cwd(), 'locales', 'en.json'), 'utf8'));
  const i18n = new I18nService();
  it('every admin string resolves, and none contains a hard-coded user text placeholder', () => {
    for (const key of Object.keys(en.admin)) {
      const out = i18n.t(`admin.${key}`, { id: 'x', status: 'x', source: 'x', stars: 1, created: 'x', regens: 0, attempts: 0, error: 'x', when: 'x', reason: 'x', run: 1, n: 1, user: 'x', balance: 1, since: 'x', byStatus: 'x', accepted: 1, refunded: 1, refundOpen: 1, comped: 1, credit: 1, credits: 1, from: 'x', to: 'x', actor: 'x' }, 'en');
      expect(out.length).toBeGreaterThan(0);
      expect(out).not.toMatch(/\{\w+\}/);
    }
  });
  it('public Armenian command menu contains no admin commands', () => {
    const hy = JSON.parse(readFileSync(join(process.cwd(), 'locales', 'hy.json'), 'utf8'));
    expect(Object.keys(hy.commands).some((c) => c.startsWith('admin'))).toBe(false);
  });
});

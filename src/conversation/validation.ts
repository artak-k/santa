const ARMENIAN_LETTER = /[\u0531-\u0556\u0561-\u0587]/gu;

export type NameScript = 'armenian' | 'latin' | 'cyrillic';

/** NFC, drop control chars and emoji, collapse whitespace. Used for every free-text input. */
export function sanitizeText(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export type NameResult = { ok: true; name: string; script: NameScript } | { ok: false };

/** First name only: 1-30 letters (hyphen/apostrophe/space allowed), a single script, no digits or symbols. */
export function validateName(raw: string): NameResult {
  const name = sanitizeText(raw);
  if (name.length < 1 || name.length > 30) return { ok: false };
  if (!/^[\p{L}\p{M}][\p{L}\p{M}'’\- ]*$/u.test(name)) return { ok: false };
  const scripts: NameScript[] = [];
  if (/\p{Script=Armenian}/u.test(name)) scripts.push('armenian');
  if (/\p{Script=Latin}/u.test(name)) scripts.push('latin');
  if (/\p{Script=Cyrillic}/u.test(name)) scripts.push('cyrillic');
  if (scripts.length !== 1) return { ok: false };
  return { ok: true, name, script: scripts[0] };
}

export function validatePronunciation(raw: string): { ok: true; text: string } | { ok: false } {
  const text = sanitizeText(raw);
  if (text.length < 1 || text.length > 40) return { ok: false };
  if (!/^[\u0531-\u0556\u0561-\u0587\-'’ ]+$/u.test(text)) return { ok: false };
  return { ok: true, text };
}

export type ScriptCheck =
  | { ok: true; text: string }
  | { ok: false; reason: 'TOO_SHORT' | 'TOO_LONG' | 'NOT_ARMENIAN'; length: number };

export const MIN_SCRIPT_CHARS = 20;

export function validateScriptText(raw: string, maxChars: number): ScriptCheck {
  const text = sanitizeText(raw);
  if (text.length < MIN_SCRIPT_CHARS) return { ok: false, reason: 'TOO_SHORT', length: text.length };
  if (text.length > maxChars) return { ok: false, reason: 'TOO_LONG', length: text.length };
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  const armenian = text.match(ARMENIAN_LETTER)?.length ?? 0;
  if (letters === 0 || armenian / letters < 0.6) return { ok: false, reason: 'NOT_ARMENIAN', length: text.length };
  return { ok: true, text };
}

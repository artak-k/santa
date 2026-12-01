export interface ModerationVerdict {
  allowed: boolean;
  /** Codes only. Never echo user text back into logs or messages. */
  reasons: string[];
}

const PHONE = /(?:\+|00)?\d[\d\s().-]{6,}\d/;
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const URL_LIKE = /(?:https?:\/\/|www\.|t\.me\/|@\w{4,})/i;
const ADDRESS_WORD = /(?:փողոց|պողոտա|շենք|բնակարան|թաղամաս)/iu;
const HAS_DIGIT = /\d/;

/**
 * Conservative stems for threatening / scary / shaming content (violence, punishment, "naughty list").
 * This is a starting point, not a complete list: a native speaker must extend it before launch,
 * including profanity.
 *
 * A stem matches only at the START of a word (optionally after the verb prefixes կ- / չ-, so
 * «կպատժեմ», «չի սպանի» are caught). Plain substring matching blocked ordinary words:
 * «ձմեռնային» (winter) contains «մեռն», «Իսպանիա» contains «սպան».
 * «վախեցն» (to frighten) is used instead of «վախեց» so the reassuring «մի՛ վախեցիր» passes.
 */
export const BLOCKED_STEMS: readonly string[] = ['սպան', 'մեռն', 'մահան', 'պատժ', 'վախեցն', 'սպառն', 'ծեծ', 'ատում եմ'];

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stemPattern = (stem: string) => new RegExp(`(?:^|[^\\p{L}])(?:կ|չ)?${escapeRegex(stem.toLowerCase())}`, 'u');
const BLOCKED_PATTERNS = BLOCKED_STEMS.map(stemPattern);

export function moderateRules(text: string, extraStems: readonly string[] = []): ModerationVerdict {
  const reasons: string[] = [];
  const lower = text.toLowerCase();
  if (PHONE.test(text)) reasons.push('PHONE_NUMBER');
  if (EMAIL.test(text)) reasons.push('EMAIL');
  if (URL_LIKE.test(text)) reasons.push('LINK');
  if (ADDRESS_WORD.test(text) && HAS_DIGIT.test(text)) reasons.push('ADDRESS');
  if ([...BLOCKED_PATTERNS, ...extraStems.map(stemPattern)].some((p) => p.test(lower))) reasons.push('SCARY_OR_HARMFUL');
  return { allowed: reasons.length === 0, reasons };
}

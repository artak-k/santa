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
 * including profanity. Matching is by substring on lower-cased text.
 */
export const BLOCKED_STEMS: readonly string[] = ['սպան', 'մեռն', 'մահան', 'պատժ', 'վախեց', 'սպառն', 'ծեծ', 'ատում եմ'];

export function moderateRules(text: string, extraStems: readonly string[] = []): ModerationVerdict {
  const reasons: string[] = [];
  const lower = text.toLowerCase();
  if (PHONE.test(text)) reasons.push('PHONE_NUMBER');
  if (EMAIL.test(text)) reasons.push('EMAIL');
  if (URL_LIKE.test(text)) reasons.push('LINK');
  if (ADDRESS_WORD.test(text) && HAS_DIGIT.test(text)) reasons.push('ADDRESS');
  if ([...BLOCKED_STEMS, ...extraStems].some((s) => lower.includes(s))) reasons.push('SCARY_OR_HARMFUL');
  return { allowed: reasons.length === 0, reasons };
}

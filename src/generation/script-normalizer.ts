// Armenian letters only (excludes punctuation such as ։ so word boundaries work).
const ARM = '\\u0531-\\u0556\\u0561-\\u0587';
const word = (src: string) => new RegExp(`(?<![${ARM}])(?:${src})(?![${ARM}])`, 'giu');

export const WESTERN_PATTERNS: ReadonlyArray<{ code: string; re: RegExp }> = [
  { code: 'KE_PRESENT', re: word('կը') }, // Western present marker (Eastern: "-ում եմ")
  { code: 'PITI_FUTURE', re: word('պիտի') }, // Western future (Eastern: "կ-" + subjunctive)
  { code: 'YLLAL_BE', re: word('ըլլալ|ըլլամ|ըլլայ') }, // Western "to be" (Eastern: լինել)
  { code: 'AL_ALSO', re: word('ալ') }, // Western "also" (Eastern: էլ)
  { code: 'ABLATIVE_EN', re: new RegExp(`(?<![${ARM}])[${ARM}]{3,}էն(?![${ARM}])`, 'giu') }, // Western ablative (Eastern: -ից)
];

export interface NormalizeResult {
  ok: boolean;
  markers: string[];
}

/**
 * Flags common Western Armenian markers. `ignoreTokens` are words (e.g. the child's name)
 * that must not be flagged: a Western-spelled name like "Արսէն" is legitimate.
 */
export function checkEasternArmenian(text: string, ignoreTokens: string[] = []): NormalizeResult {
  const ignore = new Set(ignoreTokens.flatMap((t) => t.toLowerCase().split(/\s+/)).filter(Boolean));
  const found = new Set<string>();
  for (const { code, re } of WESTERN_PATTERNS) {
    for (const m of text.matchAll(re)) {
      if (!ignore.has(m[0].toLowerCase())) found.add(code);
    }
  }
  return { ok: found.size === 0, markers: [...found] };
}

/** Trim to maxChars at a sentence end ("։") if possible, otherwise at a word boundary. */
export function trimToLimit(text: string, maxChars: number): { text: string; trimmed: boolean } {
  if (text.length <= maxChars) return { text, trimmed: false };
  const cut = text.slice(0, maxChars);
  const sentenceEnd = Math.max(cut.lastIndexOf('։'), cut.lastIndexOf('.'), cut.lastIndexOf('!'), cut.lastIndexOf('?'));
  if (sentenceEnd > maxChars * 0.5) return { text: cut.slice(0, sentenceEnd + 1).trim(), trimmed: true };
  const space = cut.lastIndexOf(' ');
  return { text: (space > 0 ? cut.slice(0, space) : cut).trim() + '։', trimmed: true };
}

import { moderateRules } from './moderation';
import { sanitizeText, validateName, validatePronunciation, validateScriptText } from './validation';

describe('validateName', () => {
  it.each([['Անի', 'armenian'], ['Անի-Մարի', 'armenian'], ['Sona', 'latin'], ["O'Neil", 'latin'], ['Соня', 'cyrillic']])('accepts %s (%s)', (n, script) => {
    expect(validateName(n)).toMatchObject({ ok: true, script });
  });
  it.each(['', ' ', '1', 'Ani2', 'Անի Anna', 'Anna Соня', '!!!', 'a'.repeat(31), '😀', 'a@b.c'])('rejects %p', (n) => {
    expect(validateName(n).ok).toBe(false);
  });
  it('sanitizes whitespace and emoji', () => {
    expect(validateName('  Անի  🎅 ')).toMatchObject({ ok: true, name: 'Անի' });
  });
});

describe('validatePronunciation / script', () => {
  it('pronunciation must be Armenian letters, up to 40', () => {
    expect(validatePronunciation('Անիիի').ok).toBe(true);
    expect(validatePronunciation('Anii').ok).toBe(false);
    expect(validatePronunciation('Ա'.repeat(41)).ok).toBe(false);
  });
  it('script length and language', () => {
    expect(validateScriptText('Ա'.repeat(19), 100)).toMatchObject({ ok: false, reason: 'TOO_SHORT' });
    expect(validateScriptText('Ա'.repeat(101), 100)).toMatchObject({ ok: false, reason: 'TOO_LONG' });
    expect(validateScriptText('Hello dear child, merry Christmas!', 100)).toMatchObject({ ok: false, reason: 'NOT_ARMENIAN' });
    expect(validateScriptText('Բարև, սիրելի Անի 🎅։ Շնորհավոր Նոր տարի։', 100)).toMatchObject({ ok: true, text: 'Բարև, սիրելի Անի ։ Շնորհավոր Նոր տարի։' });
  });
  it('sanitizeText strips control chars', () => {
    expect(sanitizeText('a\u0000b\n\nc\u200bd')).toBe('a b c d');
  });
});

describe('moderateRules', () => {
  it('passes warm child-friendly text', () => {
    expect(moderateRules('Ես քեզնով շատ հպարտ եմ։ Սիրում է նկարել։')).toEqual({ allowed: true, reasons: [] });
  });
  it.each([
    ['զանգիր 091 23 45 67', 'PHONE_NUMBER'],
    ['+37491234567', 'PHONE_NUMBER'],
    ['գրիր name@example.com', 'EMAIL'],
    ['https://example.com', 'LINK'],
    ['t.me/someone', 'LINK'],
    ['@someone_name', 'LINK'],
    ['ապրում է Արաբկիր փողոց 12', 'ADDRESS'],
    ['Ձմեռ պապը կպատժի քեզ', 'SCARY_OR_HARMFUL'],
    ['Ձմեռ պապը քեզ կվախեցնի', 'SCARY_OR_HARMFUL'],
    ['նա չի սպանի', 'SCARY_OR_HARMFUL'],
    ['Մեռնելու ես', 'SCARY_OR_HARMFUL'],
    ['(ծեծել)', 'SCARY_OR_HARMFUL'],
  ])('flags %p as %s', (text, reason) => {
    const r = moderateRules(text);
    expect(r.allowed).toBe(false);
    expect(r.reasons).toContain(reason);
  });
  it.each([
    'Ձմեռնային արձակուրդները ուրախ անցկացրու։', // «ձմեռն» contains «մեռն»
    'Մի՛ վախեցիր մթից, դու շատ քաջ ես։',
    'Այս տարի գնացիր Իսպանիա։', // «Իսպանիա» contains «սպան»
    'Ձմեռ պապը քեզ գրկում է։',
  ])('does not flag ordinary text %p', (text) => {
    expect(moderateRules(text)).toEqual({ allowed: true, reasons: [] });
  });
  it('supports extra configured stems and never echoes text', () => {
    const r = moderateRules('սա վատ բառ է', ['վատ բառ']);
    expect(r.allowed).toBe(false);
    expect(JSON.stringify(r)).not.toContain('վատ');
  });
});

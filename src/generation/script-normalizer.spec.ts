import { checkEasternArmenian, trimToLimit } from './script-normalizer';

const GOOD = 'Բարև, սիրելի Անի։ Ես Ձմեռ պապն եմ։ Լսել եմ, որ այս տարի դու շատ լավ նկարեցիր և օգնեցիր մայրիկին։ Ես քեզնով շատ հպարտ եմ։ Շարունակիր լինել բարի։ Շնորհավոր Նոր տարի և Սուրբ Ծնունդ, Անի ջան։';

describe('Eastern Armenian check', () => {
  it('accepts the reference Eastern script', () => {
    expect(checkEasternArmenian(GOOD)).toEqual({ ok: true, markers: [] });
  });
  it.each([
    ['կը սիրեմ քեզ շատ', 'KE_PRESENT'],
    ['ես պիտի գամ քեզ մոտ', 'PITI_FUTURE'],
    ['դու բարի ըլլալ պետք է', 'YLLAL_BE'],
    ['դու ալ ուրախ կլինես', 'AL_ALSO'],
    ['գալիս եմ սարերէն ու դաշտերէն', 'ABLATIVE_EN'],
  ])('flags Western form in %p', (text, code) => {
    const r = checkEasternArmenian(text);
    expect(r.ok).toBe(false);
    expect(r.markers).toContain(code);
  });
  it('does not flag Eastern look-alikes', () => {
    expect(checkEasternArmenian('Ես էլ կգամ։ Դու սիրում ես նկարել։ Կգրեմ քեզ։').ok).toBe(true);
    expect(checkEasternArmenian('Բալ և ալիք').ok).toBe(true); // "ալ" inside words is fine
  });
  it("ignores the child's own name even if Western-spelled", () => {
    expect(checkEasternArmenian('Բարև, Արսէն ջան։').ok).toBe(false); // looks like a Western ablative...
    expect(checkEasternArmenian('Բարև, Արսէն ջան։', ['Արսէն']).ok).toBe(true); // ...unless it is the child's name
    expect(checkEasternArmenian('Բարև, Վահագնէն ջան։').ok).toBe(false);
    expect(checkEasternArmenian('Բարև, Վահագնէն ջան։', ['Վահագնէն']).ok).toBe(true);
  });
});

describe('trimToLimit', () => {
  it('keeps short text', () => expect(trimToLimit('Բարև։', 50)).toEqual({ text: 'Բարև։', trimmed: false }));
  it('cuts at a sentence end', () => {
    const r = trimToLimit('Առաջին նախադասություն։ Երկրորդ նախադասություն շատ երկար է։', 40);
    expect(r).toEqual({ text: 'Առաջին նախադասություն։', trimmed: true });
  });
  it('falls back to a word boundary and always ends with a full stop', () => {
    const r = trimToLimit('բառ '.repeat(30), 20);
    expect(r.trimmed).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(21);
    expect(r.text.endsWith('։')).toBe(true);
  });
});

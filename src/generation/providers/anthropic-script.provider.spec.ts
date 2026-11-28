import { AnthropicScriptProvider, extractJson } from './anthropic-script.provider';
import { ScriptProviderError } from './script.provider';

const TEMPLATE = 'SYSTEM target={TARGET_WORDS} max={MAX_CHARS}';
const GOOD = 'Բարև, սիրելի Անի։ Ես Ձմեռ պապն եմ։ Շատ հպարտ եմ քեզնով։ Շնորհավոր Նոր տարի։';
const WESTERN = 'Բարև, Անի։ Ես կը սիրեմ քեզ շատ։ Շնորհավոր Նոր տարի։';

const reply = (obj: unknown, status = 200) => new Response(status === 200 ? JSON.stringify({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }] }) : 'err', { status });
const make = (fetchImpl: any, extra = {}) => new AnthropicScriptProvider({ apiKey: 'k', model: 'm', systemPromptTemplate: TEMPLATE, fetchImpl, sleep: async () => undefined, ...extra });
const req = { childName: 'Անի', tone: 'warm' as const, maxChars: 600, targetWords: 55, details: 'նկարել' };

describe('AnthropicScriptProvider', () => {
  it('drafts a script, interpolating limits and passing child data as JSON', async () => {
    const f = jest.fn(async () => reply({ script: GOOD, warnings: [] }));
    const r = await make(f).draftScript(req);
    expect(r).toEqual({ script: GOOD, warnings: [] });
    const body = JSON.parse((f.mock.calls[0] as any)[1].body);
    expect(body.system).toBe('SYSTEM target=55 max=600');
    expect(JSON.parse(body.messages[0].content)).toEqual({ childName: 'Անի', details: 'նկարել', tone: 'warm' });
    expect((f.mock.calls[0] as any)[1].headers['x-api-key']).toBe('k');
  });

  it('regenerates once when Western markers are found, then succeeds', async () => {
    const f = jest.fn().mockResolvedValueOnce(reply({ script: WESTERN, warnings: [] })).mockResolvedValueOnce(reply({ script: GOOD, warnings: [] }));
    const r = await make(f).draftScript(req);
    expect(r.script).toBe(GOOD);
    expect(r.warnings).toEqual([]);
    const second = JSON.parse(JSON.parse((f.mock.calls[1] as any)[1].body).messages[0].content);
    expect(second.fix).toContain('KE_PRESENT');
  });

  it('returns the script with WESTERN_MARKERS if the second attempt is still Western', async () => {
    const f = jest.fn(async () => reply({ script: WESTERN, warnings: [] }));
    const r = await make(f).draftScript(req);
    expect(f).toHaveBeenCalledTimes(2);
    expect(r.warnings).toContain('WESTERN_MARKERS');
    expect(r.script).toBe(WESTERN);
  });

  it('trims over-long output and flags it', async () => {
    const long = 'Բարև, սիրելի Անի։ ' + 'Շատ հպարտ եմ քեզնով։ '.repeat(40);
    const r = await make(async () => reply({ script: long, warnings: [] })).draftScript({ ...req, maxChars: 100 });
    expect(r.script.length).toBeLessThanOrEqual(100);
    expect(r.warnings).toContain('TOO_LONG_TRIMMED');
  });

  it('propagates UNSAFE_INPUT with an empty script', async () => {
    const r = await make(async () => reply({ script: '', warnings: ['UNSAFE_INPUT'] })).draftScript(req);
    expect(r.script).toBe('');
    expect(r.warnings).toContain('UNSAFE_INPUT');
  });

  it('retries transient errors and gives up on 4xx', async () => {
    const f = jest.fn().mockResolvedValueOnce(reply('x', 529)).mockResolvedValueOnce(reply({ script: GOOD, warnings: [] }));
    expect((await make(f).draftScript(req)).script).toBe(GOOD);
    const bad = jest.fn(async () => reply('x', 400));
    await expect(make(bad).draftScript(req)).rejects.toMatchObject({ retryable: false, status: 400 });
    expect(bad).toHaveBeenCalledTimes(1);
  });

  it('tolerates code fences / chatter around JSON and rejects junk', async () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(() => extractJson('no json here')).toThrow(ScriptProviderError);
    expect(() => extractJson('{broken')).toThrow(ScriptProviderError);
  });

  it('never leaks child data in thrown errors', async () => {
    const err = await make(async () => reply('x', 500)).draftScript({ ...req, childName: 'ԳԱՂՏՆԻ' }).catch((e) => e);
    expect(err.message).not.toContain('ԳԱՂՏՆԻ');
  });

  it('transliterates names', async () => {
    const r = await make(async () => reply({ armenian: 'Սոնա', confident: true })).transliterateName('Sona');
    expect(r).toEqual({ armenian: 'Սոնա', confident: true });
    await expect(make(async () => reply({ armenian: '' })).transliterateName('x')).rejects.toBeInstanceOf(ScriptProviderError);
  });

  it('moderation: blocks when the model says so, fails OPEN on outage', async () => {
    expect(await make(async () => reply({ allowed: false, reasons: ['SHAMING'] })).moderate('x')).toEqual({ allowed: false, reasons: ['SHAMING'] });
    expect(await make(async () => reply({ allowed: true, reasons: [] })).moderate('x')).toEqual({ allowed: true, reasons: [] });
    expect(await make(async () => reply('x', 500)).moderate('x')).toEqual({ allowed: true, reasons: [] });
  });
});

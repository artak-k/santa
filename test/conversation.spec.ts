import { ModerationResult, ScriptProvider, ScriptProviderError } from '../src/generation/providers/script.provider';
import { MockScriptProvider } from '../src/generation/providers/mock-script.provider';
import { TtsError } from '../src/generation/providers/tts.provider';
import { makeHarness } from './support/harness';

const OWN_SCRIPT = 'Բարև, սիրելի Անի։ Ես Ձմեռ պապն եմ։ Շատ հպարտ եմ քեզնով։ Շնորհավոր Նոր տարի։';

async function toReview(h: ReturnType<typeof makeHarness>, c: ReturnType<ReturnType<typeof makeHarness>['chat']>) {
  await c.command('start');
  await c.press(h.t('start.button_create'));
  await c.say('Անի');
  await c.press(h.t('button_skip')); // pronunciation
  await c.press(h.t('button_skip')); // details
  await c.press(h.t('button_ai_draft'));
  await c.press(h.t('tone_warm'));
}

describe('conversation flow (fake Telegram client)', () => {
  it('happy path: /start -> name -> AI draft -> review -> AWAITING_PAYMENT', async () => {
    const h = makeHarness();
    const c = h.chat();
    await c.command('start');
    expect(c.last.text).toBe(h.t('start.text'));
    await c.press(h.t('start.button_create'));
    expect(c.last.text).toBe(h.t('ask_name'));
    await c.say('Անի');
    expect(c.last.text).toBe(h.t('ask_pronunciation'));
    await c.press(h.t('button_skip'));
    expect(c.last.text).toBe(h.t('ask_details'));
    await c.say('սիրում է նկարել');
    expect(c.last.text).toBe(h.t('choose_mode'));
    await c.press(h.t('button_ai_draft'));
    expect(c.last.text).toBe(h.t('choose_tone'));
    await c.press(h.t('tone_funny'));
    expect(c.texts).toContain(h.t('generating_draft'));
    expect(c.last.text).toContain('Անի');
    expect(c.last.text.startsWith(h.t('review', { script: '' }).split('\n')[0])).toBe(true);
    const order = (await h.gateway.findOpenOrder(await h.gateway.ensureUser('1001').then((u) => u.id)))!;
    expect(order.status).toBe('SCRIPT_REVIEW');
    expect(order.tone).toBe('funny');
    expect(order.details).toBe('սիրում է նկարել');

    await c.press(h.t('button_confirm'));
    expect(c.out.at(-2)!.text).toBe(h.t('price_notice', { stars: 330, minutes: 5 }));
    // ...followed by a Telegram Stars invoice for exactly this order
    expect(c.last.invoice).toMatchObject({ payload: `o:${order.id}`, priceStars: 330 });
    const after = (await h.gateway.get(order.id))!;
    expect(after.status).toBe('AWAITING_PAYMENT');
    expect(after.invoiceSentAt).toBeInstanceOf(Date);
    expect(h.gateway.events.map((e) => e.to)).toEqual(['SCRIPT_REVIEW', 'AWAITING_PAYMENT']);
  });

  it('user-written script path with edit before payment', async () => {
    const h = makeHarness();
    const c = h.chat();
    await c.command('start');
    await c.press(h.t('start.button_create'));
    await c.say('Դավիթ');
    await c.press(h.t('button_skip'));
    await c.press(h.t('button_skip'));
    await c.press(h.t('button_write_own'));
    expect(c.last.text).toBe(h.t('write_own_prompt', { max_chars: 600 }));
    await c.say(OWN_SCRIPT);
    expect(c.last.text).toContain(OWN_SCRIPT);
    await c.press(h.t('button_edit'));
    expect(c.last.text).toBe(h.t('edit_prompt'));
    await c.say(OWN_SCRIPT + ' Ձմեռ պապը քեզ գրկում է։');
    expect(c.last.text).toContain('գրկում է');
    await c.press(h.t('button_confirm'));
    // edit again from AWAITING_PAYMENT goes back to SCRIPT_REVIEW
    await c.press(h.t('button_edit'));
    const o = (await h.gateway.findOpenOrder((await h.gateway.ensureUser('1001')).id))!;
    expect(o.status).toBe('SCRIPT_REVIEW');
    expect(c.last.text).toBe(h.t('edit_prompt'));
  });

  describe('input validation (Armenian error copy)', () => {
    it.each(['', '   ', 'Ann3', '😀😀', 'A'.repeat(31), 'Անի Anna', 'https://x.am', 'a@b.co'])('rejects name %p', async (bad) => {
      const h = makeHarness();
      const c = h.chat();
      await c.command('start');
      await c.press(h.t('start.button_create'));
      await c.say(bad);
      expect(c.last.text).toBe(h.t('name_invalid'));
    });

    it('rejects bad pronunciation, over-long details, bad scripts', async () => {
      const h = makeHarness({ env: { DETAILS_MAX_CHARS: '20', MAX_SCRIPT_CHARS: '100' } });
      const c = h.chat();
      await c.command('start');
      await c.press(h.t('start.button_create'));
      await c.say('Անի');
      await c.say('Latin text');
      expect(c.last.text).toBe(h.t('pron_invalid'));
      await c.press(h.t('button_skip'));
      await c.say('x'.repeat(21));
      expect(c.last.text).toBe(h.t('details_too_long', { max: 20 }));
      await c.press(h.t('button_skip'));
      await c.press(h.t('button_write_own'));
      await c.say('կարճ');
      expect(c.last.text).toBe(h.t('script_too_short', { min: 20 }));
      await c.say('Ա'.repeat(101));
      expect(c.last.text).toBe(h.t('script_too_long', { len: 101, max: 100 }));
      await c.say('This is an English greeting message for a child');
      expect(c.last.text).toBe(h.t('script_not_armenian'));
    });

    it('blocks phone numbers, links, scary content in free text', async () => {
      const h = makeHarness();
      const c = h.chat();
      await c.command('start');
      await c.press(h.t('start.button_create'));
      await c.say('Անի');
      await c.press(h.t('button_skip'));
      for (const bad of ['զանգիր +37491234567', 'տես https://spam.example', 'Ձմեռ պապը կպատժի քեզ վատ վարքի համար']) {
        await c.say(bad);
        expect(c.last.text).toBe(h.t('text_rejected'));
      }
    });

    it('uses semantic moderation from the provider', async () => {
      const strict: ScriptProvider = Object.assign(new MockScriptProvider(), {
        moderate: async (): Promise<ModerationResult> => ({ allowed: false, reasons: ['SHAMING'] }),
      });
      const h = makeHarness({ script: strict });
      const c = h.chat();
      await c.command('start');
      await c.press(h.t('start.button_create'));
      await c.say('Անի');
      await c.press(h.t('button_skip'));
      await c.say('սիրում է նկարել');
      expect(c.last.text).toBe(h.t('text_rejected'));
    });

    it('non-text messages get a friendly prompt, not a crash', async () => {
      const h = makeHarness();
      const c = h.chat();
      await c.command('start');
      await c.press(h.t('start.button_create'));
      await c.other();
      expect(c.texts).toContain(h.t('unknown_input'));
      expect(c.last.text).toBe(h.t('ask_name'));
    });
  });

  describe('Latin/Cyrillic names', () => {
    it('transliterates and requires confirmation', async () => {
      const script: ScriptProvider = Object.assign(new MockScriptProvider(), { transliterateName: async () => ({ armenian: 'Սոնա', confident: true }) });
      const h = makeHarness({ script });
      const c = h.chat();
      await c.command('start');
      await c.press(h.t('start.button_create'));
      await c.say('Sona');
      expect(c.last.text).toBe(h.t('name_confirm', { name: 'Սոնա' }));
      await c.press(h.t('button_name_ok'));
      const o = (await h.gateway.findOpenOrder((await h.gateway.ensureUser('1001')).id))!;
      expect(o.childName).toBe('Սոնա');
      expect(c.last.text).toBe(h.t('ask_pronunciation'));
    });

    it('lets the user correct the transliteration', async () => {
      const script: ScriptProvider = Object.assign(new MockScriptProvider(), { transliterateName: async () => ({ armenian: 'Սոնա', confident: false }) });
      const h = makeHarness({ script });
      const c = h.chat();
      await c.command('start');
      await c.press(h.t('start.button_create'));
      await c.say('Sona');
      await c.press(h.t('button_name_fix'));
      expect(c.last.text).toBe(h.t('ask_name'));
    });

    it('asks for Armenian letters if transliteration fails or is not Armenian', async () => {
      for (const transliterateName of [async () => { throw new ScriptProviderError('down', true); }, async () => ({ armenian: 'Sona', confident: true })]) {
        const h = makeHarness({ script: Object.assign(new MockScriptProvider(), { transliterateName }) });
        const c = h.chat();
        await c.command('start');
        await c.press(h.t('start.button_create'));
        await c.say('Sona');
        expect(c.last.text).toBe(h.t('name_need_armenian'));
      }
    });
  });

  describe('drafting', () => {
    it('falls back gracefully when AI fails', async () => {
      const script = Object.assign(new MockScriptProvider(), { draftScript: async () => { throw new ScriptProviderError('down', true); } });
      const h = makeHarness({ script });
      const c = h.chat();
      await toReview(h, c);
      expect(c.last.text).toBe(h.t('draft_failed'));
      expect(c.last.buttons!.flat().map((b) => b.text)).toEqual([h.t('button_ai_draft'), h.t('button_write_own')]);
      // still can write own script
      await c.press(h.t('button_write_own'));
      await c.say(OWN_SCRIPT);
      expect(c.last.text).toContain(OWN_SCRIPT);
    });

    it('shows warnings for trimmed and Western-marker drafts, but still lets the user review', async () => {
      const script = Object.assign(new MockScriptProvider(), { draftScript: async () => ({ script: OWN_SCRIPT, warnings: ['TOO_LONG_TRIMMED', 'WESTERN_MARKERS'] as const as any }) });
      const h = makeHarness({ script });
      const c = h.chat();
      await toReview(h, c);
      expect(c.texts).toContain(h.t('draft_trimmed'));
      expect(c.texts).toContain(h.t('draft_review_needed'));
      expect(c.last.text).toContain(OWN_SCRIPT);
    });

    it('unsafe AI output is never shown', async () => {
      const script = Object.assign(new MockScriptProvider(), { draftScript: async () => ({ script: 'Ձմեռ պապը կպատժի քեզ վատ վարքի համար։', warnings: [] }) });
      const h = makeHarness({ script });
      const c = h.chat();
      await toReview(h, c);
      expect(c.last.text).toBe(h.t('text_rejected'));
      expect(c.texts.join()).not.toContain('կպատժի');
    });

    it('caps regenerations', async () => {
      const h = makeHarness({ env: { MAX_REGENERATIONS: '2' } });
      const c = h.chat();
      await toReview(h, c);
      await c.press(h.t('button_regenerate'));
      await c.press(h.t('button_regenerate'));
      await c.press(h.t('button_regenerate')); // third press: cap of 2 reached
      expect(c.last.text).toBe(h.t('button_regenerate_limit'));
      expect([...h.gateway.orders.values()][0].regenerations).toBe(2);
    });

    it('uses the pronunciation respelling as the spoken name', async () => {
      let seen = '';
      const script = Object.assign(new MockScriptProvider(), { draftScript: async (r: { childName: string }) => { seen = r.childName; return { script: OWN_SCRIPT, warnings: [] }; } });
      const h = makeHarness({ script });
      const c = h.chat();
      await c.command('start');
      await c.press(h.t('start.button_create'));
      await c.say('Անի');
      await c.say('Անիիի');
      await c.press(h.t('button_skip'));
      await c.press(h.t('button_ai_draft'));
      await c.press(h.t('tone_warm'));
      expect(seen).toBe('Անիիի');
    });
  });

  describe('audio preview', () => {
    it('sends audio and enforces the daily cap', async () => {
      const h = makeHarness({ env: { PREVIEW_DAILY_CAP: '1' } });
      const c = h.chat();
      await toReview(h, c);
      await c.press(h.t('button_preview_audio'));
      expect(c.last.audio?.data.length).toBeGreaterThan(44);
      await c.press(h.t('button_preview_audio'));
      expect(c.last.text).toBe(h.t('preview_limit'));
    });
    it('does not burn the cap when TTS fails', async () => {
      const tts = { name: 'x', synthesize: async () => { throw new TtsError('x', 'NETWORK', true); } };
      const h = makeHarness({ tts, env: { PREVIEW_DAILY_CAP: '1' } });
      const c = h.chat();
      await toReview(h, c);
      await c.press(h.t('button_preview_audio'));
      expect(c.last.text).toBe(h.t('preview_failed'));
      await c.press(h.t('button_preview_audio'));
      expect(c.last.text).toBe(h.t('preview_failed'));
    });
  });

  describe('resume, cancel, stale buttons, rate limit, deletion', () => {
    it('/start resumes an unfinished draft at the same step (state is persisted)', async () => {
      const h = makeHarness();
      const c = h.chat();
      await c.command('start');
      await c.press(h.t('start.button_create'));
      await c.say('Անի');
      c.clear();
      await c.command('start'); // e.g. after a restart
      expect(c.last.text).toBe(h.t('resume_prompt'));
      await c.press(h.t('button_resume'));
      expect(c.last.text).toBe(h.t('ask_pronunciation'));
    });

    it('"start over" cancels the old order and creates a new one', async () => {
      const h = makeHarness();
      const c = h.chat();
      await c.command('start');
      await c.press(h.t('start.button_create'));
      const first = [...h.gateway.orders.values()][0];
      await c.command('start');
      await c.press(h.t('button_new'));
      expect(first.status).toBe('CANCELLED');
      expect(h.gateway.orders.size).toBe(2);
      expect(c.last.text).toBe(h.t('ask_name'));
    });

    it('/cancel cancels the draft; nothing to cancel otherwise', async () => {
      const h = makeHarness();
      const c = h.chat();
      await c.command('cancel');
      expect(c.last.text).toBe(h.t('nothing_to_cancel'));
      await c.command('start');
      await c.press(h.t('start.button_create'));
      await c.command('cancel');
      expect(c.last.text).toBe(h.t('cancelled'));
      expect([...h.gateway.orders.values()][0].status).toBe('CANCELLED');
    });

    it('stale buttons (old order or wrong step) are rejected', async () => {
      const h = makeHarness();
      const c = h.chat();
      await toReview(h, c);
      const confirm = c.last.buttons!.flat().find((b) => b.text === h.t('button_confirm'))!;
      await c.press(h.t('button_confirm'));
      c.clear();
      await c.raw(confirm.data); // pressing the old "confirm" again (step is now AWAITING_PAYMENT)
      expect(c.last.text).toBe(h.t('stale_button'));
      await c.raw('confirm|not-a-real-order');
      expect(c.last.text).toBe(h.t('stale_button'));
      await c.raw('bogus_action|' + confirm.data.split('|')[1]);
      expect(c.last.text).toBe(h.t('stale_button'));
    });

    it("another user cannot act on someone else's order", async () => {
      const h = makeHarness();
      const a = h.chat('1');
      const b = h.chat('2');
      await toReview(h, a);
      const confirm = a.last.buttons!.flat().find((x) => x.text === h.t('button_confirm'))!;
      await b.raw(confirm.data);
      expect(b.last.text).toBe(h.t('stale_button'));
      expect([...h.gateway.orders.values()][0].status).toBe('SCRIPT_REVIEW');
    });

    it('rate limits a flood of messages (single notice, then silence)', async () => {
      const h = makeHarness({ env: { RATE_LIMIT_MAX: '3' } });
      const c = h.chat();
      for (let i = 0; i < 8; i++) await c.command('help');
      expect(c.texts.filter((t) => t === h.t('help'))).toHaveLength(3);
      expect(c.texts.filter((t) => t === h.t('rate_limited'))).toHaveLength(1);
    });

    it('/myid shows the caller their own numeric id, identically for admins and non-admins', async () => {
      const h = makeHarness();
      const a = h.chat('9001');
      const u = h.chat('1001');
      await a.command('myid');
      await u.command('myid');
      expect(a.last.text).toBe(h.t('myid', { id: '9001' }));
      expect(u.last.text).toBe(h.t('myid', { id: '1001' }));
      expect(a.last.text.replace('9001', 'X')).toBe(u.last.text.replace('1001', 'X')); // no admin hint
    });

    it('/help /terms /paysupport work and never expose another user data', async () => {
      const h = makeHarness();
      const c = h.chat();
      await c.command('help');
      expect(c.last.text).toBe(h.t('help'));
      await c.command('terms');
      expect(c.last.text).toBe(h.t('terms', { days: 30, media_days: 14 }));
      await c.command('paysupport');
      expect(c.last.text).toBe(h.t('paysupport', { order_id: '—', hours: 24 }));
      await c.command('definitely_unknown');
      expect(c.last.text).toBe(h.t('help'));
    });

    it('/deleteme requires confirmation, cancels open orders and scrubs text', async () => {
      const h = makeHarness();
      const c = h.chat();
      await toReview(h, c);
      await c.command('deleteme');
      await c.press(h.t('button_no'));
      expect([...h.gateway.orders.values()][0].script).not.toBeNull();
      await c.command('deleteme');
      await c.press(h.t('button_yes'));
      expect(c.last.text).toBe(h.t('deleteme_done'));
      const o = [...h.gateway.orders.values()][0];
      expect(o).toMatchObject({ status: 'CANCELLED', childName: null, script: null, details: null });
    });

    it('free text with no draft shows the welcome screen', async () => {
      const h = makeHarness();
      const c = h.chat();
      await c.say('hello');
      expect(c.last.text).toBe(h.t('start.text'));
    });
  });
});

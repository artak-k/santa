import { MockTtsProvider } from '../src/generation/providers/mock-tts.provider';
import { TtsError } from '../src/generation/providers/tts.provider';
import { buildReport, runSpike } from './spike-lib';
import samples from './samples.json';

const assumptions = { priceStars: 330, starUserPriceUsd: 0.02, starPayoutUsd: 0.013, ttsCostPer1kCharsUsd: 0.1, renderCostUsd: 0.01, storageCostUsd: 0.001, amdPerUsd: 378 };

describe('tts spike', () => {
  it('ships 10 Armenian samples with distinct names', () => {
    expect(samples).toHaveLength(10);
    expect(new Set(samples.map((s) => s.childName)).size).toBe(10);
    samples.forEach((s) => expect(s.script).toContain(s.childName));
  });

  it('runs offline with the mock provider and writes one file per sample', async () => {
    const saved: string[] = [];
    const rows = await runSpike(new MockTtsProvider(), samples, [{ label: 'mock' }], async (f) => void saved.push(f));
    expect(rows.every((r) => r.ok)).toBe(true);
    expect(saved).toHaveLength(10);
    const { markdown, economics } = buildReport(rows, assumptions);
    expect(markdown).toContain('Native-speaker rating sheet');
    expect(economics.marginUsd).toBeGreaterThan(0);
  });

  it('records failures without the script text', async () => {
    const failing = { name: 'x', synthesize: async () => { throw new TtsError('boom', 'PROVIDER_UNAVAILABLE', true, 500); } };
    const rows = await runSpike(failing as any, samples.slice(0, 2), [{ label: 'm' }], async () => undefined);
    expect(rows.every((r) => !r.ok && r.error === 'boom')).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(samples[0].script);
  });
});

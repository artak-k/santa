import { computeUnitEconomics, UnitEconomics } from '../src/generation/unit-economics';
import { TtsProvider } from '../src/generation/providers/tts.provider';

export interface Sample {
  id: string;
  childName: string;
  script: string;
}
export interface Candidate {
  label: string;
  modelId?: string;
  voiceId?: string;
}
export interface SpikeRow {
  candidate: string;
  sampleId: string;
  ok: boolean;
  latencyMs: number;
  characters: number;
  bytes: number;
  mimeType?: string;
  error?: string;
  file?: string;
}

export async function runSpike(
  provider: TtsProvider,
  samples: Sample[],
  candidates: Candidate[],
  save: (file: string, data: Buffer) => Promise<void>,
  now: () => number = Date.now,
): Promise<SpikeRow[]> {
  const rows: SpikeRow[] = [];
  for (const c of candidates) {
    for (const s of samples) {
      const t0 = now();
      try {
        const r = await provider.synthesize({ text: s.script, modelId: c.modelId, voiceId: c.voiceId });
        const ext = r.mimeType === 'audio/wav' ? 'wav' : 'mp3';
        const file = `${c.label}__${s.id}.${ext}`;
        await save(file, r.audio);
        rows.push({ candidate: c.label, sampleId: s.id, ok: true, latencyMs: now() - t0, characters: r.characters, bytes: r.audio.length, mimeType: r.mimeType, file });
      } catch (err) {
        // Error message only; never the script text.
        rows.push({ candidate: c.label, sampleId: s.id, ok: false, latencyMs: now() - t0, characters: s.script.length, bytes: 0, error: (err as Error).message });
      }
    }
  }
  return rows;
}

export interface EconomicsAssumptions {
  priceStars: number;
  starUserPriceUsd: number;
  starPayoutUsd: number;
  ttsCostPer1kCharsUsd: number;
  renderCostUsd: number;
  storageCostUsd: number;
  amdPerUsd: number;
}

export function buildReport(rows: SpikeRow[], a: EconomicsAssumptions): { markdown: string; economics: UnitEconomics } {
  const byCandidate = new Map<string, SpikeRow[]>();
  rows.forEach((r) => byCandidate.set(r.candidate, [...(byCandidate.get(r.candidate) ?? []), r]));
  const avgChars = rows.length ? rows.reduce((n, r) => n + r.characters, 0) / rows.length : 0;
  const economics = computeUnitEconomics({ ...a, ttsCharacters: avgChars });

  const lines: string[] = ['# TTS spike report', '', '## Results', '', '| Candidate | OK | Failed | Avg latency (ms) | Avg chars |', '|---|---|---|---|---|'];
  for (const [name, rs] of byCandidate) {
    const ok = rs.filter((r) => r.ok);
    const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((n, x) => n + x, 0) / xs.length) : 0);
    lines.push(`| ${name} | ${ok.length} | ${rs.length - ok.length} | ${avg(ok.map((r) => r.latencyMs))} | ${avg(rs.map((r) => r.characters))} |`);
  }
  lines.push('', '## Unit economics (VERIFY every assumption before launch)', '');
  lines.push('| Item | Value |', '|---|---|');
  lines.push(`| Price | ${a.priceStars} Stars |`);
  lines.push(`| Customer pays | $${economics.customerPaysUsd} (~${economics.customerPaysAmd} AMD) |`);
  lines.push(`| You receive | $${economics.revenueUsd} (~${economics.revenueAmd} AMD), payout ratio ${economics.payoutRatio} |`);
  lines.push(`| Cost per video | $${economics.costUsd} |`);
  lines.push(`| Margin | $${economics.marginUsd} (${economics.marginPct}%) |`);
  lines.push('', '## Native-speaker rating sheet', '', 'Rate each file 1-5: name pronunciation, naturalness, Eastern Armenian accent (not Western), warmth for a child. Reject any voice that scores below 4 on pronunciation.', '');
  lines.push('| File | Name | Natural | Eastern | Warm | Notes |', '|---|---|---|---|---|---|');
  rows.filter((r) => r.ok).forEach((r) => lines.push(`| ${r.file} |  |  |  |  |  |`));
  return { markdown: lines.join('\n') + '\n', economics };
}

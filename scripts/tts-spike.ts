/**
 * Phase 0: compare ElevenLabs models/voices on Armenian samples.
 *
 *   npm run tts:spike -- --mock                       # offline, mock provider
 *   npm run tts:spike -- --models=eleven_v3,eleven_flash_v2_5 --voices=VOICE_ID_1,VOICE_ID_2   (keys come from .env)
 *
 * Output: out/spike/*.mp3|wav, out/spike/report.md, out/spike/report.json
 */
import 'dotenv/config';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { ElevenLabsTts } from '../src/generation/providers/elevenlabs-tts.provider';
import { MockTtsProvider } from '../src/generation/providers/mock-tts.provider';
import { buildReport, Candidate, runSpike, Sample } from './spike-lib';

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const flag = (name: string) => process.argv.includes(`--${name}`);
const numEnv = (k: string, d: number) => (process.env[k] ? Number(process.env[k]) : d);

async function main() {
  const outDir = join(process.cwd(), 'out', 'spike');
  await mkdir(outDir, { recursive: true });
  const samples: Sample[] = JSON.parse(await readFile(join(__dirname, 'samples.json'), 'utf8'));

  const useMock = flag('mock') || !process.env.ELEVENLABS_API_KEY;
  const voiceId = process.env.ELEVENLABS_VOICE_ID ?? '';
  const models = (arg('models') ?? process.env.ELEVENLABS_MODEL_ID ?? 'eleven_v3').split(',');
  const voices = (arg('voices') ?? voiceId).split(',').filter(Boolean);
  const candidates: Candidate[] = useMock ? [{ label: 'mock' }] : models.flatMap((m) => voices.map((v) => ({ label: `${m}__${v.slice(0, 6)}`, modelId: m, voiceId: v })));

  if (!useMock && !voiceId) throw new Error('ELEVENLABS_VOICE_ID is required for a live run');
  const provider = useMock
    ? new MockTtsProvider()
    : new ElevenLabsTts({ apiKey: process.env.ELEVENLABS_API_KEY as string, voiceId, modelId: models[0], languageCode: process.env.ELEVENLABS_LANGUAGE_CODE || undefined });

  console.log(useMock ? 'Running with MOCK provider (no network).' : `Running live: ${models.length} model(s) x ${voices.length} voice(s) x ${samples.length} samples.`);

  const rows = await runSpike(provider, samples, candidates, (file, data) => writeFile(join(outDir, file), data));
  const { markdown, economics } = buildReport(rows, {
    priceStars: numEnv('PRICE_STARS', 330),
    // Defaults are placeholders; confirm them in Telegram / Fragment before trusting the margin.
    starUserPriceUsd: numEnv('STAR_USER_PRICE_USD', 0.02),
    starPayoutUsd: numEnv('STAR_PAYOUT_USD', 0.013),
    ttsCostPer1kCharsUsd: numEnv('TTS_COST_PER_1K_CHARS_USD', 0.1),
    renderCostUsd: numEnv('RENDER_COST_USD', 0.01),
    storageCostUsd: numEnv('STORAGE_COST_USD', 0.001),
    amdPerUsd: numEnv('AMD_PER_USD', 378),
  });
  await writeFile(join(outDir, 'report.md'), markdown);
  await writeFile(join(outDir, 'report.json'), JSON.stringify({ rows, economics }, null, 2));
  const failed = rows.filter((r) => !r.ok).length;
  console.log(`Done: ${rows.length - failed} ok, ${failed} failed. Report: out/spike/report.md`);
  process.exit(failed > 0 && !useMock ? 1 : 0);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

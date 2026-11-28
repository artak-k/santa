/**
 * Try the REAL voice + REAL video locally. No Telegram, database or Redis needed.
 *
 *   npm run smoke:video -- --name "Անի" --text "Բարև, սիրելի Անի։ Ես Ձմեռ պապն եմ։ Շնորհավոր Նոր տարի։"
 *   npm run smoke:video -- --mock        # no ElevenLabs call (silent audio), still renders with ffmpeg
 *
 * Reads ELEVENLABS_API_KEY / ELEVENLABS_VOICE_ID / ELEVENLABS_MODEL_ID / VIDEO_FONT_FILE / FFMPEG_PATH from .env.
 * Output: out/smoke/santa.mp4 (open it and watch/listen), plus the raw voice file.
 */
import 'dotenv/config';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { ElevenLabsTts } from '../src/generation/providers/elevenlabs-tts.provider';
import { FfmpegRenderer } from '../src/generation/providers/ffmpeg-renderer';
import { MockTtsProvider } from '../src/generation/providers/mock-tts.provider';
import { TemplateCatalog } from '../src/generation/templates';

const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? (process.argv.includes(`--${n}`) ? process.argv[process.argv.indexOf(`--${n}`) + 1] : undefined);
const DEFAULT_TEXT = 'Բարև, սիրելի Անի։ Ես Ձմեռ պապն եմ։ Լսել եմ, որ այս տարի դու շատ լավ նկարեցիր։ Ես քեզնով շատ հպարտ եմ։ Շնորհավոր Նոր տարի և Սուրբ Ծնունդ, Անի ջան։';

async function main() {
  const name = arg('name') ?? 'Անի';
  const text = arg('text') ?? DEFAULT_TEXT;
  const useMock = process.argv.includes('--mock') || !process.env.ELEVENLABS_API_KEY;
  const out = join(process.cwd(), 'out', 'smoke');
  await mkdir(out, { recursive: true });

  const tts = useMock
    ? new MockTtsProvider()
    : new ElevenLabsTts({
        apiKey: process.env.ELEVENLABS_API_KEY as string,
        voiceId: process.env.ELEVENLABS_VOICE_ID as string,
        modelId: process.env.ELEVENLABS_MODEL_ID || 'eleven_v3',
        languageCode: process.env.ELEVENLABS_LANGUAGE_CODE || undefined,
      });
  console.log(useMock ? 'Voice: MOCK (silent). Set ELEVENLABS_API_KEY in .env for the real voice.' : `Voice: ElevenLabs model=${process.env.ELEVENLABS_MODEL_ID || 'eleven_v3'}`);

  const t0 = Date.now();
  const speech = await tts.synthesize({ text });
  console.log(`Speech: ${speech.audio.length} bytes in ${Date.now() - t0} ms (${speech.characters} characters)`);
  await writeFile(join(out, speech.mimeType === 'audio/wav' ? 'voice.wav' : 'voice.mp3'), speech.audio);

  const renderer = new FfmpegRenderer({
    catalog: TemplateCatalog.load(process.env.TEMPLATES_MANIFEST_PATH || 'templates/manifest.json'),
    ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
    ffprobePath: process.env.FFPROBE_PATH || 'ffprobe',
    fontFile: process.env.VIDEO_FONT_FILE || '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    timeoutMs: 180_000,
    maxVideoSeconds: Number(process.env.MAX_VIDEO_SECONDS || 90),
    maxBytes: Math.floor(Number(process.env.TELEGRAM_MAX_UPLOAD_MB || 48) * 1024 * 1024),
  });
  await renderer.preflight();
  const t1 = Date.now();
  const video = await renderer.render({ templateId: arg('template') ?? '', audio: speech.audio, audioMimeType: speech.mimeType, childName: name });
  await writeFile(join(out, 'santa.mp4'), video.video);
  console.log(`Video: ${(video.video.length / 1024).toFixed(0)} KB, ${video.durationSeconds.toFixed(1)} s, rendered in ${Date.now() - t1} ms`);
  console.log(`Done. Open ${join('out', 'smoke', 'santa.mp4')}`);
}

main().catch((e) => {
  console.error(`Failed: ${e?.code ?? e?.name ?? 'error'}: ${e?.message ?? e}${e?.detail ? `\n${e.detail}` : ''}`);
  process.exit(1);
});

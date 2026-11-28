import { spawnSync } from 'child_process';
import { existsSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { FfmpegRenderer } from '../src/generation/providers/ffmpeg-renderer';
import { silentWav } from '../src/generation/providers/mock-tts.provider';
import { TemplateCatalog } from '../src/generation/templates';

const FONT = ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', '/Library/Fonts/Arial Unicode.ttf', '/System/Library/Fonts/Supplemental/Arial Unicode.ttf'].find(existsSync);
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;
const d = hasFfmpeg && FONT ? describe : describe.skip; // skipped (not failed) on machines without ffmpeg or an Armenian-capable font

function probe(file: string) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height', '-of', 'json', file]);
  const j = JSON.parse(r.stdout.toString());
  return { duration: Number(j.format.duration), streams: j.streams as Array<{ codec_type: string; codec_name: string; width?: number; height?: number }> };
}

d('real FFmpeg render of the placeholder template', () => {
  const catalog = TemplateCatalog.load('templates/manifest.json');
  const renderer = () => new FfmpegRenderer({ catalog, ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', fontFile: FONT as string, timeoutMs: 120_000, maxVideoSeconds: 90, maxBytes: 48 * 1024 * 1024 });
  const render = (secs: number, name = 'Անի-Մարի') => renderer().render({ templateId: 'placeholder-fireplace', audio: silentWav(secs), audioMimeType: 'audio/wav', childName: name });
  const save = async (secs: number, name?: string) => {
    const out = await render(secs, name);
    const file = `${tmpdir()}/dzmer-it-${secs}-${Math.random().toString(36).slice(2)}.mp4`;
    require('fs').writeFileSync(file, out.video);
    return { out, file };
  };

  it('preflight passes with the real tools', async () => {
    await expect(renderer().preflight()).resolves.toBeUndefined();
  });

  it('short voice: 9:16 H.264 + AAC, length = delay + voice + tail + outro', async () => {
    const { out, file } = await save(2);
    const p = probe(file);
    expect(p.duration).toBeCloseTo(1 + 2 + 0.8 + 3, 0);
    expect(out.durationSeconds).toBeCloseTo(6.8, 1);
    const v = p.streams.find((s) => s.codec_type === 'video')!;
    expect(v).toMatchObject({ codec_name: 'h264', width: 720, height: 1280 });
    expect(p.streams.find((s) => s.codec_type === 'audio')!.codec_name).toBe('aac');
  }, 60_000);

  it('long voice: the loop segment is repeated to cover 20 s of speech', async () => {
    const { file } = await save(20);
    expect(probe(file).duration).toBeCloseTo(1 + 20 + 0.8 + 3, 0);
  }, 60_000);

  it('an Armenian name with a hyphen and an apostrophe-like character renders without error', async () => {
    const { out } = await save(3, "Անի-Մարի ’Ա");
    expect(out.video.length).toBeGreaterThan(5000);
  }, 60_000);

  it('rejects too-long speech before encoding', async () => {
    await expect(render(100)).rejects.toMatchObject({ code: 'VIDEO_TOO_LONG' });
  }, 60_000);

  it('leaves no temp files behind', async () => {
    const before = readdirSync(tmpdir()).filter((x) => x.startsWith('dzmer-') && !x.includes('-it-')).length;
    await render(1);
    expect(readdirSync(tmpdir()).filter((x) => x.startsWith('dzmer-') && !x.includes('-it-')).length).toBe(before);
  }, 60_000);

  it('a missing ffmpeg binary is a clear, non-retryable error', async () => {
    const r = new FfmpegRenderer({ catalog, ffmpegPath: '/nonexistent/ffmpeg', ffprobePath: 'ffprobe', fontFile: FONT as string, timeoutMs: 5000, maxVideoSeconds: 90, maxBytes: 1e9 });
    await expect(r.render({ templateId: '', audio: silentWav(1), audioMimeType: 'audio/wav', childName: 'Անի' })).rejects.toMatchObject({ code: 'FFMPEG_NOT_FOUND', retryable: false });
  });
});

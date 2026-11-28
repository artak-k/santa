import { existsSync, readdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { TemplateCatalog } from '../templates';
import { silentWav } from './mock-tts.provider';
import { FfmpegRenderer, ProcessRunner, RenderError, RunResult } from './ffmpeg-renderer';

const catalog = TemplateCatalog.fromManifestJson({ templates: [{ id: 't', file: 't.mp4', introSeconds: 3, loopStartSeconds: 3, loopEndSeconds: 8, outroSeconds: 3 }] }, '/b');
const base = { catalog, ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', fontFile: '/f.ttf', timeoutMs: 1000, maxVideoSeconds: 60, maxBytes: 1000 };
const req = { templateId: 't', audio: silentWav(1), audioMimeType: 'audio/wav', childName: 'Անի' };
const ok = (stdout = ''): RunResult => ({ code: 0, signal: null, stdout, stderr: '' });

/** Fake runner: ffprobe answers durations, ffmpeg writes `sizes[n]` bytes to the output path. */
function fake(sizes: number[], probe: { audio?: string; template?: string } = {}) {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  let enc = 0;
  const runner: ProcessRunner = {
    async run(cmd, args) {
      calls.push({ cmd, args });
      if (cmd === 'ffprobe') return ok(args.at(-1)!.includes('voice') ? (probe.audio ?? '10.0') : (probe.template ?? '11.0'));
      writeFileSync(args.at(-1)!, Buffer.alloc(sizes[Math.min(enc++, sizes.length - 1)]));
      return ok();
    },
  };
  return { runner, calls, encodes: () => calls.filter((c) => c.cmd === 'ffmpeg') };
}
const leftovers = () => readdirSync(tmpdir()).filter((d) => d.startsWith('dzmer-'));

describe('FfmpegRenderer (fake process runner)', () => {
  it('probes the voice and template, plans the timeline and encodes once when the size fits', async () => {
    const f = fake([500]);
    const r = await new FfmpegRenderer({ ...base, runner: f.runner }).render(req);
    expect(r.video).toHaveLength(500);
    expect(r.mimeType).toBe('video/mp4');
    expect(r.durationSeconds).toBeCloseTo(1 + 10 + 0.8 + 3);
    expect(f.encodes()).toHaveLength(1);
  });

  it('re-encodes at a lower bitrate when over the Telegram limit, then succeeds', async () => {
    const f = fake([5_000_000, 3_000_000], { audio: '10' });
    const r = await new FfmpegRenderer({ ...base, maxBytes: 4_000_000, runner: f.runner }).render(req);
    expect(r.video).toHaveLength(3_000_000);
    expect(f.encodes()).toHaveLength(2);
    expect(f.encodes()[0].args).toContain('-crf');
    expect(f.encodes()[1].args).toContain('-b:v');
  });

  it('fails clearly (non-retryable) when even a lower bitrate is too big, or the budget is absurd', async () => {
    const stuck = fake([5_000_000, 5_000_000]);
    await expect(new FfmpegRenderer({ ...base, maxBytes: 4_000_000, runner: stuck.runner }).render(req)).rejects.toMatchObject({ code: 'VIDEO_TOO_LARGE', retryable: false });
    const tiny = fake([5000]);
    await expect(new FfmpegRenderer({ ...base, maxBytes: 1000, runner: tiny.runner }).render(req)).rejects.toMatchObject({ code: 'VIDEO_TOO_LARGE', retryable: false });
    expect(tiny.encodes()).toHaveLength(1); // did not waste a second encode
  });

  it('refuses videos longer than MAX_VIDEO_SECONDS', async () => {
    const f = fake([100], { audio: '80' });
    await expect(new FfmpegRenderer({ ...base, maxBytes: 5000, runner: f.runner }).render(req)).rejects.toMatchObject({ code: 'VIDEO_TOO_LONG', retryable: false });
    expect(f.encodes()).toHaveLength(0);
  });

  it('classifies failures: bad probe and ffmpeg errors are final; a kill signal and timeouts are retryable', async () => {
    const run = (r: RunResult | Error, cmd: 'ffprobe' | 'ffmpeg') => ({
      async run(c: string) {
        if (c === cmd) {
          if (r instanceof Error) throw r;
          return r;
        }
        return ok('10');
      },
    });
    const render = (runner: ProcessRunner) => new FfmpegRenderer({ ...base, runner }).render(req).catch((e) => e);
    expect(await render(run({ code: 1, signal: null, stdout: '', stderr: 'bad' }, 'ffprobe'))).toMatchObject({ code: 'PROBE_FAILED', retryable: false });
    expect(await render(run({ code: 0, signal: null, stdout: 'nan', stderr: '' }, 'ffprobe'))).toMatchObject({ code: 'PROBE_FAILED' });
    expect(await render(run({ code: 1, signal: null, stdout: '', stderr: 'Invalid argument' }, 'ffmpeg'))).toMatchObject({ code: 'FFMPEG_FAILED', retryable: false });
    expect(await render(run({ code: null, signal: 'SIGKILL', stdout: '', stderr: '' }, 'ffmpeg'))).toMatchObject({ code: 'FFMPEG_KILLED', retryable: true });
    expect(await render(run(new RenderError('FFMPEG_TIMEOUT', true), 'ffmpeg'))).toMatchObject({ code: 'FFMPEG_TIMEOUT', retryable: true });
    expect(await render(run(new RenderError('FFMPEG_NOT_FOUND', false), 'ffmpeg'))).toMatchObject({ code: 'FFMPEG_NOT_FOUND', retryable: false });
  });

  it('always cleans its temp directory, on success and on failure', async () => {
    const before = leftovers().length;
    await new FfmpegRenderer({ ...base, runner: fake([100]).runner }).render(req);
    await new FfmpegRenderer({ ...base, runner: { run: async () => ({ code: 1, signal: null, stdout: '', stderr: '' }) } }).render(req).catch(() => undefined);
    expect(leftovers().length).toBe(before);
  });

  it('never puts the child name or script on the command line or in stderr detail', async () => {
    const f = fake([100]);
    await new FfmpegRenderer({ ...base, runner: f.runner }).render({ ...req, childName: 'ԳԱՂՏՆԻ-ԱՆՈՒՆ' });
    expect(JSON.stringify(f.calls)).not.toContain('ԳԱՂՏՆԻ');
  });

  it('preflight reports a missing font or template', async () => {
    const ran = fake([1]).runner;
    await expect(new FfmpegRenderer({ ...base, fontFile: '/nope.ttf', runner: ran }).preflight()).rejects.toThrow(/VIDEO_FONT_FILE/);
    const fontOk = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';
    if (existsSync(fontOk)) await expect(new FfmpegRenderer({ ...base, fontFile: fontOk, runner: ran }).preflight()).rejects.toThrow(/template file missing/);
  });
});

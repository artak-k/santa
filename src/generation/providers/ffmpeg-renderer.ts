import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { TemplateCatalog } from '../templates';
import { buildFfmpegArgs, planTimeline } from '../video-plan';
import type { RenderRequest, RenderResult, VideoRenderer } from './renderer.provider';

export class RenderError extends Error {
  constructor(
    public readonly code: string,
    public readonly retryable: boolean,
    /** Tail of ffmpeg's stderr, for operators. Never contains the child's name (it is passed via a file). */
    public readonly detail?: string,
  ) {
    super(`Render failed: ${code}`);
    this.name = 'RenderError';
  }
}

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}
export interface ProcessRunner {
  run(cmd: string, args: string[], opts: { timeoutMs: number }): Promise<RunResult>;
}

export class SpawnRunner implements ProcessRunner {
  run(cmd: string, args: string[], opts: { timeoutMs: number }): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }); // no shell
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, opts.timeoutMs);
      child.stdout.on('data', (d) => (stdout = (stdout + d).slice(-8000)));
      child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-8000)));
      child.on('error', (e: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        reject(new RenderError(e.code === 'ENOENT' ? 'FFMPEG_NOT_FOUND' : 'FFMPEG_SPAWN_FAILED', false, e.message));
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (timedOut) return reject(new RenderError('FFMPEG_TIMEOUT', true));
        resolve({ code, signal, stdout, stderr });
      });
    });
  }
}

export interface FfmpegRendererOptions {
  catalog: TemplateCatalog;
  ffmpegPath: string;
  ffprobePath: string;
  fontFile: string;
  timeoutMs: number;
  maxVideoSeconds: number;
  maxBytes: number;
  runner?: ProcessRunner;
  tmpRoot?: string;
}

const AUDIO_KBPS = 128;

export class FfmpegRenderer implements VideoRenderer {
  readonly name = 'ffmpeg';
  private readonly runner: ProcessRunner;

  constructor(private readonly o: FfmpegRendererOptions) {
    this.runner = o.runner ?? new SpawnRunner();
  }

  /** Verifies ffmpeg/ffprobe run and that the font and templates exist. Called once at worker start. */
  async preflight(): Promise<void> {
    for (const bin of [this.o.ffmpegPath, this.o.ffprobePath]) {
      const r = await this.runner.run(bin, ['-version'], { timeoutMs: 10_000 });
      if (r.code !== 0) throw new Error(`${bin} did not run`);
    }
    if (!existsSync(this.o.fontFile)) throw new Error(`VIDEO_FONT_FILE not found: ${this.o.fontFile}`);
    for (const id of this.o.catalog.ids()) {
      const t = this.o.catalog.get(id);
      if (!existsSync(t.absoluteFile)) throw new Error(`template file missing for "${id}": ${t.absoluteFile}`);
    }
  }

  private async duration(file: string): Promise<number> {
    const r = await this.runner.run(this.o.ffprobePath, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { timeoutMs: 30_000 });
    const secs = Number.parseFloat(r.stdout.trim());
    if (r.code !== 0 || !Number.isFinite(secs) || secs <= 0) throw new RenderError('PROBE_FAILED', false, r.stderr.slice(-500));
    return secs;
  }

  async render(req: RenderRequest): Promise<RenderResult> {
    const template = this.o.catalog.get(req.templateId);
    const dir = await mkdtemp(join(this.o.tmpRoot ?? tmpdir(), 'dzmer-'));
    try {
      const audioPath = join(dir, req.audioMimeType === 'audio/wav' ? 'voice.wav' : 'voice.mp3');
      const nameFile = join(dir, 'name.txt');
      const outPath = join(dir, 'out.mp4');
      await writeFile(audioPath, req.audio);
      await writeFile(nameFile, req.childName, 'utf8');

      const audioSeconds = await this.duration(audioPath);
      const templateDuration = await this.duration(template.absoluteFile);
      const timeline = planTimeline(template, audioSeconds);
      if (timeline.total > this.o.maxVideoSeconds) throw new RenderError('VIDEO_TOO_LONG', false);
      if (template.outroSeconds + template.introSeconds > templateDuration + 0.01) throw new RenderError('TEMPLATE_INVALID', false);

      const base = { template, templateDuration, timeline, templatePath: template.absoluteFile, audioPath, nameTextFile: nameFile, fontFile: this.o.fontFile, outputPath: outPath };
      await this.encode(buildFfmpegArgs({ ...base, crf: 23 }));
      let video = await readFile(outPath);

      if (video.length > this.o.maxBytes) {
        // Over Telegram's limit: re-encode at a bitrate that fits (with 8% headroom), or fail clearly.
        const budgetBits = this.o.maxBytes * 8 * 0.92;
        const videoBitrate = Math.floor(budgetBits / timeline.total - AUDIO_KBPS * 1000);
        if (videoBitrate < 150_000) throw new RenderError('VIDEO_TOO_LARGE', false);
        await this.encode(buildFfmpegArgs({ ...base, videoBitrate }));
        video = await readFile(outPath);
        if (video.length > this.o.maxBytes) throw new RenderError('VIDEO_TOO_LARGE', false);
      }
      return { video, mimeType: 'video/mp4', durationSeconds: timeline.total };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async encode(args: string[]) {
    const r = await this.runner.run(this.o.ffmpegPath, args, { timeoutMs: this.o.timeoutMs });
    if (r.code === 0) return;
    // Killed by a signal (e.g. out of memory) is worth retrying; a clean non-zero exit is a real error.
    throw new RenderError(r.code === null ? 'FFMPEG_KILLED' : 'FFMPEG_FAILED', r.code === null, r.stderr.slice(-1500));
  }
}

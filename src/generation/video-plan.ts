import type { TemplateSpec } from './templates';

export interface Timeline {
  intro: number;
  middle: number;
  outro: number;
  total: number;
  speechStart: number;
  speechEnd: number;
  loopLen: number;
}

/**
 * intro | loop (repeated/trimmed to fit the voice) | outro.
 * The voice starts after `audioDelaySeconds`; the outro starts after the voice ends plus `tailSeconds`,
 * so a 5 s greeting and a 25 s greeting both fit the same template.
 */
export function planTimeline(t: Pick<TemplateSpec, 'introSeconds' | 'outroSeconds' | 'loopStartSeconds' | 'loopEndSeconds' | 'audioDelaySeconds' | 'tailSeconds'>, audioSeconds: number): Timeline {
  const speechStart = t.audioDelaySeconds;
  const speechEnd = speechStart + audioSeconds;
  const beforeOutro = Math.max(t.introSeconds, speechEnd + t.tailSeconds);
  return {
    intro: t.introSeconds,
    middle: beforeOutro - t.introSeconds,
    outro: t.outroSeconds,
    total: beforeOutro + t.outroSeconds,
    speechStart,
    speechEnd,
    loopLen: t.loopEndSeconds - t.loopStartSeconds,
  };
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

export interface FfmpegPlanInput {
  template: TemplateSpec;
  templateDuration: number;
  timeline: Timeline;
  templatePath: string;
  audioPath: string;
  nameTextFile: string;
  fontFile: string;
  outputPath: string;
  /** Constant-quality encode (first pass). */
  crf?: number;
  /** Target video bitrate in bits/s (size-capped re-encode). Overrides crf. */
  videoBitrate?: number;
}

/**
 * Wraps a value in single quotes for a filtergraph option. Values that contain a single quote (or a line
 * break) are refused instead of escaped: every value here is a path we created or a validated expression.
 */
const q = (v: string) => {
  if (/['\n\r]/.test(v)) throw new Error('unsafe value for an ffmpeg filter option');
  return `'${v}'`;
};

/**
 * Builds the ffmpeg argument list (no shell involved). The child's name is passed through a text FILE,
 * never on the command line, so it needs no escaping and cannot inject filter syntax.
 */
export function buildFfmpegArgs(i: FfmpegPlanInput): string[] {
  const { template: t, timeline: tl } = i;
  const F = t.fps;
  const outroStart = Math.max(0, i.templateDuration - t.outroSeconds);
  const hasIntro = tl.intro > 0.01;
  const hasMiddle = tl.middle > 0.05;
  const hasOutro = tl.outro > 0.01;

  const parts: string[] = [];
  const labels: string[] = [];
  const segs = [hasIntro, hasMiddle, hasOutro].filter(Boolean).length;

  parts.push(`[0:v]fps=${F},scale=${t.width}:${t.height}:force_original_aspect_ratio=increase,crop=${t.width}:${t.height},setsar=1,format=yuv420p,split=${segs}${['[s0]', '[s1]', '[s2]'].slice(0, segs).join('')}`);
  let n = 0;
  if (hasIntro) {
    parts.push(`[s${n++}]trim=start=0:end=${r3(tl.intro)},setpts=PTS-STARTPTS[intro]`);
    labels.push('[intro]');
  }
  if (hasMiddle) {
    const frames = Math.max(1, Math.round(tl.loopLen * F));
    const extraLoops = Math.max(0, Math.ceil(tl.middle / tl.loopLen));
    parts.push(
      `[s${n++}]trim=start=${r3(t.loopStartSeconds)}:end=${r3(t.loopEndSeconds)},setpts=PTS-STARTPTS,loop=loop=${extraLoops}:size=${frames}:start=0,trim=duration=${r3(tl.middle)},setpts=PTS-STARTPTS[mid]`,
    );
    labels.push('[mid]');
  }
  if (hasOutro) {
    parts.push(`[s${n++}]trim=start=${r3(outroStart)}:end=${r3(i.templateDuration)},setpts=PTS-STARTPTS[outro]`);
    labels.push('[outro]');
  }
  parts.push(`${labels.join('')}concat=n=${labels.length}:v=1:a=0[v0]`);

  // Name: fades in at 0.3 s, holds, fades out over the last 0.5 s of the intro.
  const end = Math.max(tl.intro, 0.9);
  const alpha = `if(lt(t,0.3),0,if(lt(t,1.0),(t-0.3)/0.7,if(lt(t,${r3(end - 0.5)}),1,max(0,(${r3(end)}-t)/0.5))))`;
  parts.push(
    `[v0]drawtext=fontfile=${q(i.fontFile)}:textfile=${q(i.nameTextFile)}:fontsize=${t.nameOverlay.fontSize}:fontcolor=${t.nameOverlay.color}:x=${q(t.nameOverlay.x)}:y=${q(t.nameOverlay.y)}:alpha=${q(alpha)}:enable=${q(`between(t,0,${r3(end)})`)}:borderw=3:bordercolor=black@0.6[v]`,
  );

  const delayMs = Math.round(tl.speechStart * 1000);
  parts.push(`[1:a]adelay=${delayMs}:all=1,apad,atrim=0:${r3(tl.total)},asetpts=PTS-STARTPTS,aresample=44100[a]`);

  const rate = i.videoBitrate ? ['-b:v', String(i.videoBitrate), '-maxrate', String(Math.round(i.videoBitrate * 1.25)), '-bufsize', String(i.videoBitrate * 2)] : ['-crf', String(i.crf ?? 23)];
  return [
    '-hide_banner', '-nostdin', '-y', '-loglevel', 'error',
    '-i', i.templatePath,
    '-i', i.audioPath,
    '-filter_complex', parts.join(';'),
    '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-preset', 'veryfast', ...rate, '-pix_fmt', 'yuv420p', '-r', String(F),
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100',
    '-movflags', '+faststart',
    '-t', String(r3(tl.total)),
    i.outputPath,
  ];
}

import { TemplateCatalog } from './templates';
import { buildFfmpegArgs, planTimeline } from './video-plan';

const spec = TemplateCatalog.fromManifestJson({ templates: [{ id: 't', file: 't.mp4', introSeconds: 3, loopStartSeconds: 3, loopEndSeconds: 8, outroSeconds: 3, audioDelaySeconds: 1, tailSeconds: 0.8 }] }, '/b').get('t');
const input = (over: object = {}) => ({ template: spec, templateDuration: 11, timeline: planTimeline(spec, 10), templatePath: '/t/t.mp4', audioPath: '/tmp/d/voice.mp3', nameTextFile: '/tmp/d/name.txt', fontFile: '/f/font.ttf', outputPath: '/tmp/d/out.mp4', ...over });

describe('planTimeline', () => {
  it('a long voice stretches the loop; the outro comes after the voice plus the tail', () => {
    const t = planTimeline(spec, 10);
    expect(t.speechStart).toBe(1);
    expect(t.speechEnd).toBe(11);
    expect(t.middle).toBeCloseTo(11 + 0.8 - 3);
    expect(t.total).toBeCloseTo(11.8 + 3);
  });
  it('a very short voice never makes the video shorter than intro + outro', () => {
    const t = planTimeline(spec, 0.5);
    expect(t.middle).toBe(0);
    expect(t.total).toBe(6);
  });
  it('total grows linearly with the voice length (5 s and 25 s both fit one template)', () => {
    expect(planTimeline(spec, 25).total - planTimeline(spec, 5).total).toBeCloseTo(20);
  });
});

describe('buildFfmpegArgs', () => {
  const args = (over?: object) => buildFfmpegArgs(input(over));
  const filter = (a: string[]) => a[a.indexOf('-filter_complex') + 1];

  it('builds intro / loop / outro segments, concatenated, with the voice delayed and padded to the total', () => {
    const f = filter(args());
    expect(f).toContain('split=3');
    expect(f).toContain('trim=start=0:end=3');
    expect(f).toContain('trim=start=3:end=8');
    expect(f).toMatch(/loop=loop=\d+:size=150:start=0/); // 5 s * 30 fps
    expect(f).toContain('trim=start=8:end=11');
    expect(f).toContain('concat=n=3:v=1:a=0');
    expect(f).toContain('adelay=1000:all=1,apad,atrim=0:14.8');
    expect(f).toContain('scale=720:1280');
  });

  it('shows the name from a TEXT FILE; the name itself never appears on the command line', () => {
    const a = args();
    const joined = a.join(' ');
    expect(filter(a)).toContain("textfile='/tmp/d/name.txt'");
    expect(joined).not.toContain('Անի');
    expect(a.every((x) => !x.includes('\n'))).toBe(true);
  });

  it('is a plain argument array (no shell) with sane encode settings', () => {
    const a = args();
    expect(a).toEqual(expect.arrayContaining(['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', '-crf', '23']));
    expect(a.at(-1)).toBe('/tmp/d/out.mp4');
    expect(a[a.indexOf('-t') + 1]).toBe('14.8');
  });

  it('size-capped mode uses a bitrate instead of crf', () => {
    const a = args({ videoBitrate: 800_000 });
    expect(a).not.toContain('-crf');
    expect(a[a.indexOf('-b:v') + 1]).toBe('800000');
    expect(a[a.indexOf('-maxrate') + 1]).toBe('1000000');
  });

  it('omits the middle when the voice is shorter than the intro, and omits a zero-length outro', () => {
    const short = filter(args({ timeline: planTimeline(spec, 0.5) }));
    expect(short).toContain('split=2');
    expect(short).toContain('concat=n=2');
    expect(short).not.toContain('loop=');
    const noOutro = TemplateCatalog.fromManifestJson({ templates: [{ id: 't', file: 't.mp4', introSeconds: 3, loopStartSeconds: 3, loopEndSeconds: 8, outroSeconds: 0 }] }, '/b').get('t');
    const f = filter(buildFfmpegArgs(input({ template: noOutro, timeline: planTimeline(noOutro, 10) })));
    expect(f).toContain('concat=n=2');
  });

  it('refuses values that could break out of a filter option', () => {
    expect(() => args({ fontFile: "/f/it's.ttf" })).toThrow(/unsafe/);
    expect(() => args({ nameTextFile: '/tmp/x\nrm' })).toThrow(/unsafe/);
  });
});

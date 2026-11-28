import { TemplateCatalog } from './templates';

const ok = { id: 'fire', file: 'fire.mp4', introSeconds: 3, loopStartSeconds: 3, loopEndSeconds: 8, outroSeconds: 3 };
const make = (t: object | object[], extra: object = {}) => TemplateCatalog.fromManifestJson({ templates: Array.isArray(t) ? t : [t], ...extra }, '/base');

describe('template manifest', () => {
  it('applies defaults and resolves relative paths against the manifest folder', () => {
    const t = make(ok).get('fire');
    expect(t).toMatchObject({ fps: 30, width: 720, height: 1280, audioDelaySeconds: 1, tailSeconds: 0.8, absoluteFile: '/base/fire.mp4' });
    expect(t.nameOverlay).toMatchObject({ x: '(w-text_w)/2', fontSize: 72, color: 'white' });
    expect(make({ ...ok, file: '/abs/x.mp4' }).get('fire').absoluteFile).toBe('/abs/x.mp4');
  });

  it('the default template is the first one, or the one named; unknown ids fall back to it', () => {
    const c = make([ok, { ...ok, id: 'second' }]);
    expect(c.defaultId).toBe('fire');
    expect(c.get('nope').id).toBe('fire');
    expect(c.get(null).id).toBe('fire');
    expect(c.get('second').id).toBe('second');
    expect(make([ok, { ...ok, id: 'second' }], { default: 'second' }).get('').id).toBe('second');
    expect(c.ids()).toEqual(['fire', 'second']);
  });

  it.each([
    ['loop end before start', { ...ok, loopEndSeconds: 2 }],
    ['loop starts inside the intro', { ...ok, introSeconds: 5, loopStartSeconds: 3 }],
    ['bad id', { ...ok, id: 'Bad Id!' }],
    ['negative outro', { ...ok, outroSeconds: -1 }],
    ['quote in x expression', { ...ok, nameOverlay: { x: "5';drawbox=", y: '10' } }],
    ['bracket in y expression', { ...ok, nameOverlay: { y: 'h[0]' } }],
    ['semicolon in color', { ...ok, nameOverlay: { color: 'red;x' } }],
    ['absurd fps', { ...ok, fps: 500 }],
  ])('rejects %s', (_n, t) => {
    expect(() => make(t)).toThrow(/Invalid templates manifest/);
  });

  it('rejects an empty list, duplicate ids and an undefined default', () => {
    expect(() => TemplateCatalog.fromManifestJson({ templates: [] }, '/b')).toThrow();
    expect(() => make([ok, ok])).toThrow(/Duplicate template id/);
    expect(() => make(ok, { default: 'ghost' })).toThrow(/Default template/);
  });

  it('the shipped manifest is valid and its file exists', () => {
    const c = TemplateCatalog.load('templates/manifest.json');
    expect(c.get().id).toBe('placeholder-fireplace');
    expect(require('fs').existsSync(c.get().absoluteFile)).toBe(true);
  });
});

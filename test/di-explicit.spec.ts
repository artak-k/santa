import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

/**
 * Dev servers such as tsx/esbuild do not emit decorator metadata, so constructor injection
 * by type silently yields `undefined`. Every injected constructor parameter must use an
 * explicit @Inject(...) so the app works under ANY runner.
 */
const walk = (d: string): string[] =>
  readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : f.endsWith('.ts') && !f.endsWith('.spec.ts') ? [join(d, f)] : []));

/** Split constructor params on top-level commas only (decorators contain parentheses). */
function splitParams(src: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of src) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Returns the text inside the balanced parentheses that follow `constructor`, per decorated class. */
function constructorParams(src: string): Array<{ cls: string; params: string }> {
  const found: Array<{ cls: string; params: string }> = [];
  const classRe = /@(?:Injectable|Controller)\([^)]*\)\s*export class (\w+)/g;
  for (const m of src.matchAll(classRe)) {
    const from = (m.index ?? 0) + m[0].length;
    const nextClass = src.indexOf('\nexport class', from);
    const body = src.slice(from, nextClass === -1 ? undefined : nextClass);
    const at = body.indexOf('constructor(');
    if (at === -1) continue;
    let depth = 0;
    let i = at + 'constructor'.length;
    const begin = i + 1;
    for (; i < body.length; i++) {
      if (body[i] === '(') depth++;
      if (body[i] === ')' && --depth === 0) break;
    }
    found.push({ cls: m[1], params: body.slice(begin, i) });
  }
  return found;
}

describe('explicit dependency injection', () => {
  const files = walk(join(process.cwd(), 'src'));

  it('scans a meaningful number of constructors (guards against a broken scanner)', () => {
    const total = files.flatMap((f) => constructorParams(readFileSync(f, 'utf8'))).length;
    expect(total).toBeGreaterThan(8);
  });

  for (const file of files) {
    for (const { cls, params } of constructorParams(readFileSync(file, 'utf8'))) {
      it(`${file.replace(process.cwd() + '/', '')}: ${cls} constructor params use @Inject`, () => {
        for (const p of splitParams(params)) {
          expect({ cls, param: p, explicit: /@Inject\(/.test(p) }).toEqual({ cls, param: p, explicit: true });
        }
      });
    }
  }
});

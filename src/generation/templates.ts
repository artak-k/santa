import { readFileSync } from 'fs';
import { dirname, isAbsolute, resolve } from 'path';
import { z } from 'zod';

// Expressions go into an ffmpeg filter, so only plain arithmetic is allowed (no quotes, brackets or semicolons).
const EXPR = /^[\w\s+\-*/().,]{1,80}$/;
const overlay = z.object({
  x: z.string().regex(EXPR, 'x must be a simple expression').default('(w-text_w)/2'),
  y: z.string().regex(EXPR, 'y must be a simple expression').default('h*0.12'),
  fontSize: z.number().int().min(10).max(400).default(72),
  color: z.string().regex(/^[#0-9a-zA-Z@.]{3,20}$/, 'color must be a simple ffmpeg color').default('white'),
});

const templateSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,48}$/),
    description: z.string().optional(),
    /** Relative paths are resolved against the manifest's folder. */
    file: z.string().min(1),
    /** [0, introSeconds) plays once. */
    introSeconds: z.number().min(0),
    /** [loopStartSeconds, loopEndSeconds) repeats for as long as the voice needs. */
    loopStartSeconds: z.number().min(0),
    loopEndSeconds: z.number().positive(),
    /** The LAST outroSeconds of the file play once at the end. */
    outroSeconds: z.number().min(0),
    fps: z.number().int().min(10).max(60).default(30),
    width: z.number().int().min(240).max(2160).default(720),
    height: z.number().int().min(240).max(3840).default(1280),
    /** Silence before the voice starts. */
    audioDelaySeconds: z.number().min(0).max(10).default(1),
    /** Time the loop keeps playing after the voice ends, before the outro. */
    tailSeconds: z.number().min(0).max(10).default(0.8),
    nameOverlay: overlay.default({ x: '(w-text_w)/2', y: 'h*0.12', fontSize: 72, color: 'white' }),
  })
  .refine((t) => t.loopEndSeconds > t.loopStartSeconds, { message: 'loopEndSeconds must be greater than loopStartSeconds', path: ['loopEndSeconds'] })
  .refine((t) => t.loopStartSeconds >= t.introSeconds, { message: 'the loop must start at or after the intro', path: ['loopStartSeconds'] });

const manifestSchema = z.object({ default: z.string().optional(), templates: z.array(templateSchema).min(1) });

export type TemplateSpec = z.infer<typeof templateSchema> & { absoluteFile: string };

export class TemplateCatalog {
  private constructor(
    private readonly byId: Map<string, TemplateSpec>,
    readonly defaultId: string,
  ) {}

  static fromManifestJson(json: unknown, baseDir: string): TemplateCatalog {
    const parsed = manifestSchema.safeParse(json);
    if (!parsed.success) {
      throw new Error(`Invalid templates manifest:\n${parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n')}`);
    }
    const byId = new Map<string, TemplateSpec>();
    for (const t of parsed.data.templates) {
      if (byId.has(t.id)) throw new Error(`Duplicate template id: ${t.id}`);
      byId.set(t.id, { ...t, absoluteFile: isAbsolute(t.file) ? t.file : resolve(baseDir, t.file) });
    }
    const def = parsed.data.default ?? parsed.data.templates[0].id;
    if (!byId.has(def)) throw new Error(`Default template "${def}" is not defined`);
    return new TemplateCatalog(byId, def);
  }

  static load(manifestPath: string): TemplateCatalog {
    const abs = resolve(manifestPath);
    return TemplateCatalog.fromManifestJson(JSON.parse(readFileSync(abs, 'utf8')), dirname(abs));
  }

  /** Unknown/empty ids fall back to the default template. */
  get(id?: string | null): TemplateSpec {
    return this.byId.get(id ?? '') ?? (this.byId.get(this.defaultId) as TemplateSpec);
  }

  ids(): string[] {
    return [...this.byId.keys()];
  }
}

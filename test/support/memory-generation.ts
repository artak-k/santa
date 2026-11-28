import { GenerationData, GenerationReadRepo } from '../../src/generation/generation-data';
import { MemoryStorageProvider } from '../../src/generation/providers/memory-storage.provider';
import { RenderRequest, RenderResult, VideoRenderer } from '../../src/generation/providers/renderer.provider';
import { TtsProvider, TtsRequest, TtsResult } from '../../src/generation/providers/tts.provider';
import { GenerationPipelineService } from '../../src/generation/generation-pipeline.service';
import { MemoryOrderGateway } from './memory';

export class MemoryGenerationReadRepo implements GenerationReadRepo {
  constructor(private readonly gw: MemoryOrderGateway) {}
  async load(orderId: string): Promise<GenerationData | null> {
    const o = this.gw.orders.get(orderId);
    if (!o) return null;
    const tg = [...this.gw.users.entries()].find(([, id]) => id === o.userId)![0];
    return { orderId, userTgId: tg, status: o.status, source: o.source, creditGrantId: (o as any).creditGrantId ?? null, script: o.script, childName: o.childName, pronunciation: o.pronunciation, templateId: null };
  }
}

/** Fake ElevenLabs: counts calls, can fail on demand. Errors are consumed one per call. */
export class FakeTts implements TtsProvider {
  readonly name = 'fake';
  calls: TtsRequest[] = [];
  errors: Array<Error | null> = [];
  /** Runs inside synthesize(), e.g. to simulate the order changing while we work. */
  hook: (() => void) | null = null;
  async synthesize(req: TtsRequest): Promise<TtsResult> {
    this.calls.push(req);
    this.hook?.();
    const e = this.errors.shift();
    if (e) throw e;
    return { audio: Buffer.from('ID3-fake-mp3-audio'), mimeType: 'audio/mpeg', characters: req.text.length };
  }
}

export class FakeRenderer implements VideoRenderer {
  readonly name = 'fake';
  calls: RenderRequest[] = [];
  errors: Array<Error | null> = [];
  bytes = 2048;
  async render(req: RenderRequest): Promise<RenderResult> {
    this.calls.push(req);
    const e = this.errors.shift();
    if (e) throw e;
    return { video: Buffer.alloc(this.bytes, 1), mimeType: 'video/mp4', durationSeconds: 12 };
  }
}

export function makePipeline(h: { gateway: MemoryOrderGateway; payRepo: any; bridge: any; i18n: any; cfg: any; now: { value: Date }; storage?: MemoryStorageProvider }) {
  const tts = new FakeTts();
  const renderer = new FakeRenderer();
  const storage = h.storage ?? new MemoryStorageProvider();
  const pipeline = new GenerationPipelineService(h.payRepo, new MemoryGenerationReadRepo(h.gateway), tts, renderer, storage, h.bridge, h.i18n, h.cfg, { now: () => new Date(h.now.value) });
  return { pipeline, tts, renderer, storage };
}

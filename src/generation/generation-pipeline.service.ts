import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { CLOCK, Clock, systemClock } from '../common/clock';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/env.schema';
import { I18nService } from '../locales/i18n.service';
import { OrderSource, OrderStatus } from '../orders/order-status';
import { DeliveryError, JobRecord, PAYMENTS_REPO, PaymentsRepo, TELEGRAM_BRIDGE, TelegramBridge } from '../payments/types';
import { GENERATION_READ_REPO, GenerationData, GenerationReadRepo } from './generation-data';
import { RenderError } from './providers/ffmpeg-renderer';
import { VIDEO_RENDERER, VideoRenderer } from './providers/renderer.provider';
import { StorageError } from './providers/s3-storage.provider';
import { STORAGE_PROVIDER, StorageProvider } from './providers/storage.provider';
import { TTS_PROVIDER, TtsError, TtsProvider } from './providers/tts.provider';

/** A stage failed in a way worth retrying. BullMQ catches this and schedules the next attempt. */
export class RetryableGenerationError extends Error {
  constructor(public readonly code: string) {
    super(`Generation attempt failed (${code}); will retry`);
    this.name = 'RetryableGenerationError';
  }
}

export class GenerationFailure extends Error {
  constructor(
    public readonly code: string,
    public readonly retryable: boolean,
  ) {
    super(code);
    this.name = 'GenerationFailure';
  }
}

/** The order changed under us (refunded, cancelled): stop quietly, never deliver. */
class StopRun extends Error {
  constructor(public readonly reason: string) {
    super(reason);
  }
}

export type PipelineOutcome = { status: 'done' } | { status: 'skipped'; reason: string } | { status: 'failed_final'; code: string };

export interface RunInput {
  orderId: string;
  /** 1-based attempt number (BullMQ attemptsMade + 1). */
  attempt: number;
  maxAttempts: number;
}

export function classifyFailure(err: unknown): GenerationFailure {
  if (err instanceof GenerationFailure) return err;
  if (err instanceof TtsError) return new GenerationFailure(`TTS_${err.code}`, err.retryable);
  if (err instanceof RenderError) return new GenerationFailure(`RENDER_${err.code}`, err.retryable);
  if (err instanceof StorageError) return new GenerationFailure(`STORAGE_${err.code}`, err.retryable);
  if (err instanceof DeliveryError) return new GenerationFailure(`DELIVERY_${err.kind}`, err.retryable);
  return new GenerationFailure('UNEXPECTED', true); // e.g. a database blip: bounded by maxAttempts
}

const extFor = (mime: string) => (mime === 'audio/wav' ? 'wav' : 'mp3');
const mimeFor = (key: string) => (key.endsWith('.wav') ? 'audio/wav' : 'audio/mpeg');

/**
 * The generation pipeline for ONE paid (or comped) order:
 *   prepare script -> speech (ElevenLabs) -> video (FFmpeg) -> store -> deliver -> READY
 *
 * Safe to run repeatedly: each stage stores its output (storage key on the job row) and is skipped when
 * its output already exists, so a retry never calls TTS again after it succeeded and never sends the
 * video twice. No code here touches payments: a retry can never charge anybody.
 */
@Injectable()
export class GenerationPipelineService {
  private readonly log = new Logger(GenerationPipelineService.name);

  constructor(
    @Inject(PAYMENTS_REPO) private readonly repo: PaymentsRepo,
    @Inject(GENERATION_READ_REPO) private readonly read: GenerationReadRepo,
    @Inject(TTS_PROVIDER) private readonly tts: TtsProvider,
    @Inject(VIDEO_RENDERER) private readonly renderer: VideoRenderer,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    @Inject(TELEGRAM_BRIDGE) private readonly bridge: TelegramBridge,
    @Inject(I18nService) private readonly i18n: I18nService,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @Optional() @Inject(CLOCK) private readonly clock: Clock = systemClock,
  ) {}

  private t(key: string, params: Record<string, string | number> = {}) {
    return this.i18n.t(key, params, this.cfg.DEFAULT_LOCALE);
  }

  async run({ orderId, attempt, maxAttempts }: RunInput): Promise<PipelineOutcome> {
    const started = await this.begin(orderId, attempt);
    if (!started.ok) return { status: 'skipped', reason: started.reason };

    try {
      const data = (await this.read.load(orderId)) as GenerationData;
      const script = this.prepareScript(data.script);

      // Work backwards from what already exists: delivered -> done; a stored video -> only deliver;
      // otherwise make the speech (unless it exists) and the video. Never redo a finished stage.
      let job = await this.job(orderId);
      if (!job.deliveredAt) {
        let videoKey: string | null = job.videoKey && (await this.storage.get(job.videoKey)) ? job.videoKey : null;
        if (!videoKey) {
          const audioKey = await this.speechStage(data, job, script);
          videoKey = await this.videoStage(data, await this.job(orderId), audioKey);
        }
        job = await this.job(orderId);
        await this.deliverStage(data, job, videoKey);
      }
      await this.complete(orderId);
      return { status: 'done' };
    } catch (err) {
      if (err instanceof StopRun) return { status: 'skipped', reason: err.reason };
      const failure = classifyFailure(err);
      await this.safely(() => this.repo.tx((tx) => tx.updateJob(orderId, { lastErrorCode: failure.code })));

      if (failure.retryable && attempt < maxAttempts) {
        this.log.warn(`generation attempt ${attempt}/${maxAttempts} failed (${failure.code}) for order ${orderId.slice(0, 8)}; retrying`);
        if (attempt === 1) {
          const d = await this.read.load(orderId).catch(() => null);
          if (d) await this.bridge.sendText(d.userTgId, this.t('generation_retrying'));
        }
        throw new RetryableGenerationError(failure.code);
      }
      await this.failFinal(orderId, failure.code);
      return { status: 'failed_final', code: failure.code };
    }
  }

  // ------------------------------------------------------------------ stages

  private async job(orderId: string): Promise<JobRecord> {
    const j = await this.repo.tx((tx) => tx.getJob(orderId));
    if (!j) throw new GenerationFailure('NO_JOB', false);
    return j;
  }

  private prepareScript(script: string | null): string {
    // Exactly what the user approved: no AI rewriting here. Only whitespace is normalized.
    const text = (script ?? '').replace(/\s+/g, ' ').trim();
    if (!text) throw new GenerationFailure('EMPTY_SCRIPT', false);
    return text;
  }

  /** Stop if the order was refunded/cancelled while we were working (never spend money or deliver for it). */
  private async assertStillRunnable(orderId: string) {
    const d = await this.read.load(orderId);
    if (!d || d.status !== OrderStatus.GENERATING) throw new StopRun('ORDER_CHANGED');
  }

  private async speechStage(data: GenerationData, job: JobRecord, script: string): Promise<string> {
    if (job.audioKey && (await this.storage.get(job.audioKey))) return job.audioKey; // already paid for: reuse
    await this.assertStillRunnable(data.orderId);
    const spoken = await this.tts.synthesize({ text: script });
    const key = `orders/${data.orderId}/voice.${extFor(spoken.mimeType)}`;
    await this.storage.put(key, spoken.audio, spoken.mimeType);
    await this.repo.tx((tx) => tx.updateJob(data.orderId, { audioKey: key, stage: 'AUDIO' }));
    return key;
  }

  private async videoStage(data: GenerationData, job: JobRecord, audioKey: string): Promise<string> {
    if (job.videoKey && (await this.storage.get(job.videoKey))) return job.videoKey;
    const audio = await this.storage.get(audioKey);
    if (!audio) throw new GenerationFailure('AUDIO_MISSING', true); // next attempt regenerates the speech
    const rendered = await this.renderer.render({
      templateId: data.templateId ?? '',
      audio,
      audioMimeType: mimeFor(audioKey),
      childName: data.childName ?? '',
    });
    const maxBytes = this.cfg.TELEGRAM_MAX_UPLOAD_MB * 1024 * 1024;
    if (rendered.video.length > maxBytes) throw new GenerationFailure('VIDEO_TOO_LARGE', false);
    const key = `orders/${data.orderId}/video.mp4`;
    await this.storage.put(key, rendered.video, 'video/mp4');
    await this.repo.tx((tx) => tx.updateJob(data.orderId, { videoKey: key, stage: 'VIDEO' }));
    return key;
  }

  private async deliverStage(data: GenerationData, job: JobRecord, videoKey: string): Promise<void> {
    if (job.deliveredAt) return; // already sent in an earlier attempt
    const video = await this.storage.get(videoKey);
    if (!video) throw new GenerationFailure('VIDEO_MISSING', true);
    await this.assertStillRunnable(data.orderId);
    await this.bridge.sendVideo(data.userTgId, video, { caption: this.t('ready'), filename: 'dzmer-pap.mp4' });
    // Written immediately after the send: a retry after this point must never send the video again.
    await this.repo.tx((tx) => tx.updateJob(data.orderId, { deliveredAt: this.clock.now(), stage: 'DELIVERED' }));
  }

  // ------------------------------------------------------------- transitions

  /** PAID -> GENERATING (or resume GENERATING). Refuses anything else. */
  private async begin(orderId: string, attempt: number): Promise<{ ok: true } | { ok: false; reason: string }> {
    return this.repo.tx(async (tx) => {
      const order = await tx.lockOrder(orderId);
      if (!order) return { ok: false, reason: 'ORDER_MISSING' } as const;
      const job = await tx.getJob(orderId);
      if (!job) return { ok: false, reason: 'NO_JOB' } as const;
      if (job.status === 'SUCCEEDED' || order.status === OrderStatus.READY) return { ok: false, reason: 'ALREADY_DONE' } as const;
      if (order.status === OrderStatus.PAID) await tx.transition(orderId, OrderStatus.GENERATING, 'worker_started');
      else if (order.status !== OrderStatus.GENERATING) return { ok: false, reason: `ORDER_${order.status}` } as const; // refunded, cancelled, failed...
      await tx.updateJob(orderId, { status: 'RUNNING', attempts: attempt });
      return { ok: true } as const;
    });
  }

  private async complete(orderId: string) {
    const expires = new Date(this.clock.now().getTime() + this.cfg.MEDIA_RETENTION_DAYS * 86_400_000);
    // Data minimization: the raw voice file is not needed once the video is delivered. Forget its key only
    // if the object is really gone, so the retention sweeper can still find it otherwise.
    const finished = await this.job(orderId);
    const audioKey = finished.audioKey;
    const videoKey = finished.videoKey;
    let audioGone = false;
    if (audioKey) audioGone = await this.storage.delete(audioKey).then(() => true, () => false);
    await this.repo.tx(async (tx) => {
      const order = await tx.lockOrder(orderId);
      // If an admin refunded the order mid-run the video is already delivered; do not fight the new state.
      if (order?.status === OrderStatus.GENERATING) await tx.transition(orderId, OrderStatus.READY, 'generated');
      await tx.updateJob(orderId, { status: 'SUCCEEDED', stage: 'DONE', lastErrorCode: null, ...(audioGone ? { audioKey: null } : {}) });
      if (videoKey) await tx.setOrderMedia(orderId, videoKey, expires);
    });
  }

  /** Final failure: order FAILED, credits back for free orders, user told in Armenian, admins alerted. */
  private async failFinal(orderId: string, code: string) {
    const outcome = await this.repo.tx(async (tx) => {
      const order = await tx.lockOrder(orderId);
      if (!order || order.status !== OrderStatus.GENERATING) return null;
      await tx.transition(orderId, OrderStatus.FAILED, 'generation_failed');
      await tx.updateJob(orderId, { status: 'FAILED', lastErrorCode: code });
      let creditRestored = false;
      if (order.source === OrderSource.CREDIT && order.creditGrantId) {
        creditRestored = await tx.restoreCredit(order.creditGrantId);
        // Clear the link so a later admin refund can never give the same credit back twice.
        await tx.setOrderSource(orderId, OrderSource.CREDIT, null);
      }
      return { source: order.source as string, creditRestored };
    });
    if (!outcome) return;

    const d = await this.read.load(orderId);
    await this.bridge.alertAdmins(`GENERATION FAILED order=${orderId.slice(0, 8)} source=${outcome.source} error=${code}${outcome.creditRestored ? ' (credit restored)' : ''}`);
    if (!d) return;
    if (outcome.source === OrderSource.PAID) {
      await this.bridge.sendText(d.userTgId, this.t('generation_failed'), [[{ text: this.t('button_request_refund'), data: `refund|${orderId}` }]]);
    } else {
      await this.bridge.sendText(d.userTgId, this.t('generation_failed_free'));
    }
  }

  private async safely(fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch {
      /* bookkeeping only */
    }
  }
}

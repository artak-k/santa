import { Module } from '@nestjs/common';
import { existsSync } from 'fs';
import { APP_CONFIG } from '../config/config.module';
import { AppConfig, resolveProviders } from '../config/env.schema';
import { PaymentsModule } from '../payments/payments.module';
import { GENERATION_READ_REPO } from './generation-data';
import { GenerationPipelineService } from './generation-pipeline.service';
import { GenerationWorkerService } from './generation.worker';
import { PrismaGenerationReadRepo } from './prisma-generation.repo';
import { AnthropicScriptProvider } from './providers/anthropic-script.provider';
import { ElevenLabsTtsProvider } from './providers/elevenlabs-tts.provider';
import { FfmpegRenderer } from './providers/ffmpeg-renderer';
import { MemoryStorageProvider } from './providers/memory-storage.provider';
import { MockScriptProvider } from './providers/mock-script.provider';
import { MockTtsProvider } from './providers/mock-tts.provider';
import { MockVideoRenderer } from './providers/mock-renderer.provider';
import { VIDEO_RENDERER } from './providers/renderer.provider';
import { S3StorageProvider } from './providers/s3-storage.provider';
import { SCRIPT_PROVIDER } from './providers/script.provider';
import { STORAGE_PROVIDER } from './providers/storage.provider';
import { TTS_PROVIDER } from './providers/tts.provider';
import { TemplateCatalog } from './templates';

/**
 * Providers are chosen once from config (see resolveProviders). Everything else depends only on the
 * interfaces, so switching a provider never touches order, payment or pipeline logic.
 */
@Module({
  imports: [PaymentsModule],
  providers: [
    {
      provide: TTS_PROVIDER,
      inject: [APP_CONFIG],
      useFactory: (c: AppConfig) => (resolveProviders(c).tts === 'mock' ? new MockTtsProvider() : new ElevenLabsTtsProvider(c)),
    },
    {
      provide: SCRIPT_PROVIDER,
      inject: [APP_CONFIG],
      // Real AI drafting is used whenever a key is configured, even while other providers are mocked.
      useFactory: (c: AppConfig) => (c.SCRIPT_AI_API_KEY ? new AnthropicScriptProvider({ apiKey: c.SCRIPT_AI_API_KEY, model: c.SCRIPT_AI_MODEL }) : new MockScriptProvider()),
    },
    {
      provide: VIDEO_RENDERER,
      inject: [APP_CONFIG],
      useFactory: (c: AppConfig) => {
        if (resolveProviders(c).renderer === 'mock') return new MockVideoRenderer();
        if (!existsSync(c.VIDEO_FONT_FILE)) {
          throw new Error(`VIDEO_FONT_FILE not found: ${c.VIDEO_FONT_FILE}. Set it to a .ttf file that contains Armenian letters.`);
        }
        return new FfmpegRenderer({
          catalog: TemplateCatalog.load(c.TEMPLATES_MANIFEST_PATH),
          ffmpegPath: c.FFMPEG_PATH,
          ffprobePath: c.FFPROBE_PATH,
          fontFile: c.VIDEO_FONT_FILE,
          timeoutMs: c.FFMPEG_TIMEOUT_SECONDS * 1000,
          maxVideoSeconds: c.MAX_VIDEO_SECONDS,
          maxBytes: Math.floor(c.TELEGRAM_MAX_UPLOAD_MB * 1024 * 1024),
        });
      },
    },
    {
      provide: STORAGE_PROVIDER,
      inject: [APP_CONFIG],
      useFactory: (c: AppConfig) =>
        resolveProviders(c).storage === 'memory'
          ? new MemoryStorageProvider()
          : new S3StorageProvider({ endpoint: c.S3_ENDPOINT as string, region: c.S3_REGION, bucket: c.S3_BUCKET as string, accessKeyId: c.S3_ACCESS_KEY as string, secretAccessKey: c.S3_SECRET_KEY as string }),
    },
    { provide: GENERATION_READ_REPO, useClass: PrismaGenerationReadRepo },
    GenerationPipelineService,
    GenerationWorkerService,
  ],
  exports: [TTS_PROVIDER, SCRIPT_PROVIDER, VIDEO_RENDERER, STORAGE_PROVIDER, GenerationPipelineService],
})
export class GenerationModule {}

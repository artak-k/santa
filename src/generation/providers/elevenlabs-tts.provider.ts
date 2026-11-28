import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../../config/config.module';
import type { AppConfig } from '../../config/env.schema';
import { TtsError, TtsProvider, TtsRequest, TtsResult } from './tts.provider';

export interface ElevenLabsOptions {
  apiKey: string;
  voiceId: string;
  modelId: string;
  /** Optional: sent only if set (models that do not support it reject the request). */
  languageCode?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  voiceSettings?: { stability: number; similarity_boost: number; style: number; speed?: number };
}

/** Classify an HTTP status. Only transient failures are retryable (never 4xx validation/content errors). */
export function classifyElevenLabsStatus(status: number): TtsError['code'] {
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 500) return 'PROVIDER_UNAVAILABLE';
  if (status === 401 || status === 403) return 'AUTH';
  if (status === 402) return 'QUOTA';
  if (status >= 400) return 'INVALID_REQUEST';
  return 'UNKNOWN';
}

const RETRYABLE = new Set<TtsError['code']>(['RATE_LIMITED', 'PROVIDER_UNAVAILABLE', 'TIMEOUT', 'NETWORK']);

export class ElevenLabsTts implements TtsProvider {
  readonly name = 'elevenlabs';
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: ElevenLabsOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async synthesize(req: TtsRequest): Promise<TtsResult> {
    const voiceId = req.voiceId ?? this.opts.voiceId;
    const url = `${this.opts.baseUrl ?? 'https://api.elevenlabs.io'}/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs ?? 60_000);

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'xi-api-key': this.opts.apiKey, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
        body: JSON.stringify({
          text: req.text,
          model_id: req.modelId ?? this.opts.modelId,
          ...((req.languageCode ?? this.opts.languageCode) ? { language_code: req.languageCode ?? this.opts.languageCode } : {}),
          voice_settings: this.opts.voiceSettings ?? { stability: 0.5, similarity_boost: 0.75, style: 0.2 },
        }),
        signal: controller.signal,
      });
    } catch (err) {
      const aborted = (err as Error)?.name === 'AbortError';
      // Never include request text in error messages.
      throw new TtsError(aborted ? 'ElevenLabs request timed out' : 'ElevenLabs network error', aborted ? 'TIMEOUT' : 'NETWORK', true);
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      const code = classifyElevenLabsStatus(res.status);
      throw new TtsError(`ElevenLabs responded with HTTP ${res.status}`, code, RETRYABLE.has(code), res.status);
    }
    const audio = Buffer.from(await res.arrayBuffer());
    if (audio.length === 0) throw new TtsError('ElevenLabs returned empty audio', 'PROVIDER_UNAVAILABLE', true, res.status);
    return { audio, mimeType: 'audio/mpeg', characters: req.text.length };
  }
}

@Injectable()
export class ElevenLabsTtsProvider extends ElevenLabsTts {
  constructor(@Inject(APP_CONFIG) c: AppConfig) {
    super({
      apiKey: c.ELEVENLABS_API_KEY as string,
      voiceId: c.ELEVENLABS_VOICE_ID as string,
      modelId: c.ELEVENLABS_MODEL_ID,
      languageCode: c.ELEVENLABS_LANGUAGE_CODE,
    });
  }
}

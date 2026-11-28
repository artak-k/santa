export const TTS_PROVIDER = Symbol('TTS_PROVIDER');

export interface TtsRequest {
  text: string;
  voiceId?: string;
  modelId?: string;
  languageCode?: string;
}

export interface TtsResult {
  audio: Buffer;
  mimeType: string;
  /** Number of billable characters sent to the provider. */
  characters: number;
  /** Approximate duration if the provider reports it (seconds). */
  durationSeconds?: number;
}

export type TtsErrorCode = 'RATE_LIMITED' | 'PROVIDER_UNAVAILABLE' | 'TIMEOUT' | 'NETWORK' | 'INVALID_REQUEST' | 'AUTH' | 'QUOTA' | 'UNKNOWN';

export class TtsError extends Error {
  constructor(
    message: string,
    public readonly code: TtsErrorCode,
    public readonly retryable: boolean,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'TtsError';
  }
}

export interface TtsProvider {
  readonly name: string;
  synthesize(req: TtsRequest): Promise<TtsResult>;
}

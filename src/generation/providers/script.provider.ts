export const SCRIPT_PROVIDER = Symbol('SCRIPT_PROVIDER');

export type Tone = 'warm' | 'funny' | 'encouraging';

export interface ScriptRequest {
  /** The name exactly as it should be SPOKEN (pronunciation respelling if the user gave one). */
  childName: string;
  details?: string;
  tone: Tone;
  maxChars: number;
  targetWords: number;
}

export type ScriptWarning = 'UNSAFE_INPUT' | 'NAME_UNCLEAR' | 'TOO_LONG_TRIMMED' | 'WESTERN_MARKERS';

export interface ScriptResult {
  script: string;
  warnings: ScriptWarning[];
}

export class ScriptProviderError extends Error {
  constructor(
    message: string,
    public readonly retryable: boolean,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'ScriptProviderError';
  }
}

export interface ModerationResult {
  allowed: boolean;
  reasons: string[];
}

/** AI draft, name transliteration and semantic moderation. */
export interface ScriptProvider {
  readonly name: string;
  draftScript(req: ScriptRequest): Promise<ScriptResult>;
  transliterateName(name: string): Promise<{ armenian: string; confident: boolean }>;
  moderate(text: string): Promise<ModerationResult>;
}

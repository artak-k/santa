export const VIDEO_RENDERER = Symbol('VIDEO_RENDERER');
export const LIP_SYNC_PROVIDER = Symbol('LIP_SYNC_PROVIDER');

export interface RenderRequest {
  templateId: string;
  audio: Buffer;
  audioMimeType: string;
  childName: string;
}
export interface RenderResult {
  video: Buffer;
  mimeType: 'video/mp4';
  durationSeconds: number;
}
/** FfmpegRenderer arrives in Phase 5. */
export interface VideoRenderer {
  readonly name: string;
  render(req: RenderRequest): Promise<RenderResult>;
}

/**
 * Reserved for a talking-avatar / lip-sync provider (see docs/lip-sync-research.md).
 * Real providers are asynchronous (submit, then poll or receive a webhook), so the contract is job based.
 * Not implemented in v1.
 */
export interface LipSyncRequest {
  /** The Ձմեռ պապ character image (created once, stored as a template asset). */
  imageKey: string;
  /** Armenian speech from the TtsProvider. */
  audio: Buffer;
  audioMimeType: string;
  resolution: '480p' | '720p';
}
export type LipSyncStatus =
  | { state: 'pending' }
  | { state: 'done'; video: Buffer; durationSeconds: number }
  | { state: 'failed'; retryable: boolean };
export interface LipSyncProvider {
  readonly name: string;
  submit(req: LipSyncRequest): Promise<{ providerJobId: string }>;
  poll(providerJobId: string): Promise<LipSyncStatus>;
}

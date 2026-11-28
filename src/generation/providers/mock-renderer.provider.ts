import { Injectable } from '@nestjs/common';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { RenderRequest, RenderResult, VideoRenderer } from './renderer.provider';

/** Returns a tiny valid MP4 (assets/mock-video.mp4) so a real Telegram bot can play the "video" in local tests. */
@Injectable()
export class MockVideoRenderer implements VideoRenderer {
  readonly name = 'mock';
  async render(req: RenderRequest): Promise<RenderResult> {
    const file = join(process.cwd(), 'assets', 'mock-video.mp4');
    const video = existsSync(file) ? readFileSync(file) : Buffer.from(`mock-video:${req.templateId}`);
    return { video, mimeType: 'video/mp4', durationSeconds: 2 };
  }
}

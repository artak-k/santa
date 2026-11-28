import { Injectable } from '@nestjs/common';
import { TtsProvider, TtsRequest, TtsResult } from './tts.provider';

/** Builds a valid silent 16-bit mono WAV so FFmpeg and tests work with no network. */
export function silentWav(seconds: number, sampleRate = 22050): Buffer {
  const samples = Math.max(1, Math.round(seconds * sampleRate));
  const dataSize = samples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

@Injectable()
export class MockTtsProvider implements TtsProvider {
  readonly name = 'mock';
  /** ~14 characters of speech per second is a rough stand-in for duration. */
  async synthesize(req: TtsRequest): Promise<TtsResult> {
    const durationSeconds = Math.max(1, req.text.length / 14);
    return { audio: silentWav(durationSeconds), mimeType: 'audio/wav', characters: req.text.length, durationSeconds };
  }
}

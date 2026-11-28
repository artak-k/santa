import { MockTtsProvider, silentWav } from './mock-tts.provider';

describe('MockTtsProvider', () => {
  it('returns a valid WAV with duration proportional to text', async () => {
    const short = await new MockTtsProvider().synthesize({ text: 'a'.repeat(14) });
    const long = await new MockTtsProvider().synthesize({ text: 'a'.repeat(140) });
    expect(short.audio.subarray(0, 4).toString()).toBe('RIFF');
    expect(short.audio.subarray(8, 12).toString()).toBe('WAVE');
    expect(long.audio.length).toBeGreaterThan(short.audio.length * 5);
    expect(short.mimeType).toBe('audio/wav');
  });
  it('header sizes are consistent', () => {
    const w = silentWav(1, 8000);
    expect(w.readUInt32LE(4)).toBe(w.length - 8);
    expect(w.readUInt32LE(40)).toBe(w.length - 44);
  });
});

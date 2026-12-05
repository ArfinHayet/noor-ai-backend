import { SAMPLE_RATE } from './khutbah.config';

const HEADER_BYTES = 44;
const BYTES_PER_SAMPLE = 2;

export function wavDurationMs(audio: Buffer, maxBytes: number): number | null {
  if (audio.length <= HEADER_BYTES || audio.length > maxBytes || audio.length % BYTES_PER_SAMPLE) return null;
  if (
    audio.toString('ascii', 0, 4) !== 'RIFF' ||
    audio.readUInt32LE(4) !== audio.length - 8 ||
    audio.toString('ascii', 8, 16) !== 'WAVEfmt ' ||
    audio.readUInt32LE(16) !== 16 ||
    audio.readUInt16LE(20) !== 1 ||
    audio.readUInt16LE(22) !== 1 ||
    audio.readUInt32LE(24) !== SAMPLE_RATE ||
    audio.readUInt32LE(28) !== SAMPLE_RATE * BYTES_PER_SAMPLE ||
    audio.readUInt16LE(32) !== BYTES_PER_SAMPLE ||
    audio.readUInt16LE(34) !== 16 ||
    audio.toString('ascii', 36, 40) !== 'data' ||
    audio.readUInt32LE(40) !== audio.length - HEADER_BYTES
  ) return null;
  return (audio.length - HEADER_BYTES) / BYTES_PER_SAMPLE / SAMPLE_RATE * 1000;
}

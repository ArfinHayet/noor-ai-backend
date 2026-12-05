import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigService } from '@nestjs/config';
import { GeminiService } from '../gemini/gemini.service';
import { GeminiKeyService } from '../rag/services/gemini-key.service';
import { McpService } from '../mcp/mcp.service';
import { ipQuotaKey } from '../khutbah/khutbah-access';
import { wavDurationMs } from '../khutbah/khutbah-audio';
import { loadKhutbahConfig } from '../khutbah/khutbah.config';
import { normalizeArabic, reconcileContinuity } from '../khutbah/khutbah-continuity';
import { parseKhutbahOutput, estimateKhutbahCost, readKhutbahUsage, KhutbahProviderError } from '../khutbah/khutbah-gemini';
import { describeKhutbahLanguage, getKhutbahLanguageDetector, matchesKhutbahTargetLanguage } from '../khutbah/khutbah-language';
import { emptyContinuity, GeminiKhutbahResponse, GeminiSegment } from '../khutbah/khutbah.types';

function wav(ms: number) {
  const bytes = 32 * ms;
  const audio = Buffer.alloc(44 + bytes);
  audio.write('RIFF', 0);
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.write('WAVEfmt ', 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(16_000, 24);
  audio.writeUInt32LE(32_000, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write('data', 36);
  audio.writeUInt32LE(bytes, 40);
  return audio;
}

const segment = (options: Partial<GeminiSegment> = {}): GeminiSegment => ({
  arabic: 'إِنَّ اللهَ مَعَ الصَّابِرِينَ', translation: 'God is with those who are patient.',
  startOffsetMs: 0, endOffsetMs: 900, isIncomplete: false, isUnclear: false,
  isOverlapCandidate: false, completesPrevious: false, ...options,
});
const output = (segments: GeminiSegment[], unfinishedArabic = ''): GeminiKhutbahResponse =>
  ({ containsSpeech: Boolean(segments.length), segments, unfinishedArabic });
const chunk = (sequence: number, startTimeMs: number, endTimeMs: number, overlapDurationMs = 0) =>
  ({ sequence, startTimeMs, endTimeMs, overlapDurationMs });

test('WAV validation verifies sample-derived length and rejects malformed headers', () => {
  const audio = wav(1000);
  assert.equal(wavDurationMs(audio, audio.length), 1000);
  assert.equal(wavDurationMs(audio, audio.length - 1), null);
  assert.equal(wavDurationMs(audio.subarray(0, -2), audio.length), null);
  audio.writeUInt16LE(2, 22);
  assert.equal(wavDurationMs(audio, audio.length), null);
});

test('network quota normalizes mapped IPv4 and groups IP privacy addresses', () => {
  const key = (ip: string) => ipQuotaKey(ip, 'test-only');
  assert.equal(key('127.0.0.1'), key('::ffff:127.0.0.1'));
  assert.equal(key('2001:0db8:0:1:3::2'), key('2001:db8::1:ffff:abcd:2:3'));
  assert.notEqual(key('2001:db8:0:1::1'), key('2001:db8:0:2::1'));
});

test('overlap alignment drops only duplicated complete pairs inside the shared window', () => {
  assert.equal(normalizeArabic('  إِنَّ اللَّــهَ، مَعَ الصَّابِرِينَ! '), 'ان الله مع الصابرين');
  const prior = reconcileContinuity(emptyContinuity, output([
    segment({ startOffsetMs: 8100, endOffsetMs: 9000 }),
  ]), chunk(1, 0, 10000), false);
  const repeated = reconcileContinuity(prior.context, output([
    segment({ startOffsetMs: 150, endOffsetMs: 950, isOverlapCandidate: true }),
    segment({ startOffsetMs: 2500, endOffsetMs: 3450, isOverlapCandidate: true }),
  ]), chunk(2, 8000, 18000, 2000), true);
  assert.equal(repeated.segments.length, 1);
  assert.equal(repeated.segments[0].startTimeMs, 10500);
  assert.equal(repeated.segments[0].translation, 'God is with those who are patient.');
  const intentional = reconcileContinuity(prior.context, output([segment({ startOffsetMs: 150, endOffsetMs: 950 })]),
    chunk(2, 8000, 18000, 2000), true);
  assert.equal(intentional.segments.length, 1);
});

test('incomplete sentences keep their stable ID and discontinuities mark them unclear', () => {
  const prior = reconcileContinuity(emptyContinuity, output([
    segment({ arabic: 'إن الله مع', translation: 'God is with', isIncomplete: true, startOffsetMs: 8000, endOffsetMs: 9000 }),
  ], 'إن الله مع'), chunk(1, 0, 10000), false);
  assert.equal(prior.segments[0].status, 'provisional');
  const patched = reconcileContinuity(prior.context, output([segment({ completesPrevious: true })]),
    chunk(2, 8000, 18000, 2000), true);
  assert.equal(patched.segments.length, 1);
  assert.equal(patched.segments[0].id, prior.segments[0].id);
  assert.equal(patched.segments[0].status, 'final');
  const gap = reconcileContinuity(prior.context, output([]), chunk(2, 12000, 22000), false);
  assert.equal(gap.segments[0].status, 'unclear');
  assert.equal(gap.context.unfinishedArabic, '');
});

test('runtime provider validation rejects malformed, impossible and non-silent output', () => {
  assert.deepEqual(parseKhutbahOutput(JSON.stringify(output([])), 10_000), output([]));
  assert.throws(() => parseKhutbahOutput('{', 10_000));
  assert.throws(() => parseKhutbahOutput(JSON.stringify(output([segment({ endOffsetMs: 101 })])), 100));
  assert.throws(() => parseKhutbahOutput(JSON.stringify({ ...output([segment()]), containsSpeech: false }), 10_000));
  assert.throws(() => parseKhutbahOutput(JSON.stringify(output([segment({ isIncomplete: true })])), 10_000));
  assert.throws(() => parseKhutbahOutput(JSON.stringify(output([segment(), segment()])), 10_000));
});

test('usage uses provider modality counts and does not double-count thinking', () => {
  const usage = readKhutbahUsage({
    promptTokenCount: 1000, cachedContentTokenCount: 100, candidatesTokenCount: 150,
    thoughtsTokenCount: 50, totalTokenCount: 1200,
    promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 190 }, { modality: 'TEXT', tokenCount: 810 }],
  });
  assert.equal(usage.audioInputTokens, 190);
  const prices = { input: 0.30, cachedInput: 0.03, output: 2.5 };
  assert.equal(estimateKhutbahCost(usage, prices), 0.000773);
  assert.equal(estimateKhutbahCost({ ...usage, thinkingTokens: null }, prices), 0.000773);
  assert.equal(estimateKhutbahCost(readKhutbahUsage(undefined), prices), null);
});

test('language detection checks each sentence and supports future locale entries', async () => {
  const detector = await getKhutbahLanguageDetector();
  const fixtures = [
    ['bn', 'নিশ্চয়ই আল্লাহ ধৈর্যশীলদের সঙ্গে আছেন।', 'God is with those who are patient.'],
    ['en', 'God is with those who are patient.', 'Les gens trouvent du réconfort dans la patience.'],
    ['ur', 'بے شک اللہ صبر کرنے والوں کے ساتھ ہے۔', 'والله مع الصابرين في الدنيا والآخرة.'],
    ['hi', 'निश्चय ही अल्लाह धैर्य रखने वालों के साथ है।', 'God is with those who are patient.'],
  ];
  for (const [code, correct, incorrect] of fixtures) {
    const target = describeKhutbahLanguage(code);
    assert.equal(await matchesKhutbahTargetLanguage(correct, target, detector), true, code);
    assert.equal(await matchesKhutbahTargetLanguage(incorrect, target, detector), false, code);
    assert.equal(await matchesKhutbahTargetLanguage(`${correct} ${incorrect}`, target, detector), false, code);
    assert.equal(await matchesKhutbahTargetLanguage('', target, detector), true, code);
    assert.equal(await matchesKhutbahTargetLanguage('١٢:٣٠', target, detector), true, code);
  }
});

test('installed SDK sends the selected locale and rejects wrong-language subtitles before returning them', async () => {
  const original = globalThis.fetch;
  const sdk = new GeminiService(new ConfigService({ gemini: { apiKey: 'test-only' } }),
    {} as McpService, { getNextKey: async () => null } as unknown as GeminiKeyService);
  let blocked = false;
  let calls = 0;
  let renderedText = 'God is with those who are patient.';
  let systemInstruction = '';
  let requestedLanguage = '';
  globalThis.fetch = async (url, init) => {
    calls++;
    assert.match(String(url), /gemini-3\.5-flash-lite:generateContent/);
    assert.ok(init?.signal);
    const request = JSON.parse(String(init?.body));
    assert.equal(request.contents[0].parts[1].inlineData.mimeType, 'audio/wav');
    assert.equal(request.generationConfig.responseMimeType, 'application/json');
    assert.equal(request.generationConfig.thinkingConfig.thinkingLevel, 'MINIMAL');
    assert.equal(request.tools, undefined);
    requestedLanguage = JSON.parse(request.contents[0].parts[0].text).targetLanguageCode;
    systemInstruction = request.systemInstruction.parts[0].text;
    return new Response(JSON.stringify({
      candidates: blocked ? [{ finishReason: 'SAFETY' }] : [{
        finishReason: 'STOP', content: { role: 'model', parts: [{
          text: JSON.stringify(output([segment({ translation: renderedText })])),
        }] },
      }],
      modelVersion: 'gemini-3.5-flash-lite', usageMetadata: {
        promptTokenCount: 90, candidatesTokenCount: 10, totalTokenCount: 100, thoughtsTokenCount: 0,
      },
    }), { headers: { 'content-type': 'application/json' } });
  };
  try {
    const input = { audio: wav(1_000), durationMs: 1_000, overlapDurationMs: 0, targetLanguage: 'en' as const,
      context: { previousArabic: '', unfinishedArabic: '' }, config: loadKhutbahConfig() };
    const result = await sdk.translateKhutbahAudio(input);
    assert.equal(result.version, 'gemini-3.5-flash-lite');
    assert.equal(result.usage.thinkingTokens, 0);
    const bangla = { ...input, targetLanguage: 'bn' as const };
    await assert.rejects(sdk.translateKhutbahAudio(bangla), error =>
      error instanceof KhutbahProviderError && error.code === 'provider_language_mismatch' && error.usage.inputTokens === 90);
    assert.equal(requestedLanguage, 'bn');
    renderedText = 'নিশ্চয়ই আল্লাহ ধৈর্যশীলদের সঙ্গে আছেন।';
    const retry = await sdk.translateKhutbahAudio({ ...bangla, attempt: 2 });
    assert.equal(retry.result.segments[0].translation, renderedText);
    assert.match(systemInstruction, /check each translation sentence/);
    blocked = true;
    await assert.rejects(sdk.translateKhutbahAudio(input),
      error => error instanceof KhutbahProviderError && error.code === 'provider_blocked' && error.usage.inputTokens === 90);
    assert.equal(calls, 4);

    let upstreamStarted: () => void;
    const waitingForUpload = new Promise<void>(resolve => { upstreamStarted = resolve; });
    globalThis.fetch = async (_url, init) => {
      assert.ok(init?.signal);
      await new Promise<never>((_, reject) => {
        const signal = init.signal!;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        upstreamStarted();
      });
      throw new Error('Expected Gemini fetch to abort');
    };
    const aborter = new AbortController();
    const pending = sdk.translateKhutbahAudio({ ...input, cancellation: aborter.signal });
    await waitingForUpload;
    aborter.abort();
    await assert.rejects(pending, error => error instanceof KhutbahProviderError && error.code === 'provider_interrupted');
  } finally {
    globalThis.fetch = original;
  }
});

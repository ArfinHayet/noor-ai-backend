import { Injectable, Logger, HttpException, HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import {
  GoogleGenerativeAI,
  Content,
  FunctionCall,
  FunctionDeclaration,
  FunctionCallingMode,
  GenerativeModel,
  GenerationConfig,
  Part,
} from '@google/generative-ai';
import { McpService } from '../mcp/mcp.service';
import { GeminiKeyService } from '../rag/services/gemini-key.service';
import { canPlayQuran, parseQuranRequest, QuranRequest, ToolExecutionContext } from '../mcp/quran-request';

import { KhutbahConfig } from '../khutbah/khutbah.config';
import { GeminiKhutbahResponse, TargetLanguage } from '../khutbah/khutbah.types';
import { describeKhutbahLanguage, getKhutbahLanguageDetector, matchesKhutbahTargetLanguage } from '../khutbah/khutbah-language';
import {
  classifyKhutbahProviderError, KHUTBAH_TRANSLATION_PROMPT_V1, KhutbahProviderError,
  khutbahResponseSchema, parseKhutbahOutput, readKhutbahUsage,
} from '../khutbah/khutbah-gemini';

export interface GeminiMessage {
  role: 'user' | 'model';
  parts: Array<{
    text?: string;
    functionCall?: { name: string; args: Record<string, unknown> };
    functionResponse?: { name: string; response: { result: string } };
  }>;
}

export interface GeminiTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface AgenticLoopResult {
  text: string;
  media?: unknown[];
}

export type AgenticStreamEvent =
  | { type: 'chunk'; text: string }
  | { type: 'media'; media: unknown };

type AgentPart = Part & {
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: FunctionCall & { id?: string };
};

/**
 * Represents the detected intent of a user's message.
 * - `quran_recitation` — user requests audio for an identified Quranic passage
 * - `prayer_time`      — user asks for salah/namaz/prayer times
 * - `hijri_calendar`   — user asks about Hijri dates, Ramadan, Eid, or Islamic calendar
 * - `greeting`         — greetings, introductions, "how are you", "what can you do"
 * - `off_topic`        — questions with zero plausible Islamic angle (weather, code, sports scores…)
 * - `general`          — any Islamic question incl. borderline ones; also the safe fallback on error
 */
export type MessageIntent =
  | 'quran_recitation'
  | 'quran_text'
  | 'prayer_time'
  | 'hijri_calendar'
  | 'greeting'
  | 'off_topic'
  | 'general';

/** The supported language codes — mirrors the codes in the main system prompt. */
export type SupportedLanguage = 'ar' | 'bn' | 'en' | 'es' | 'fr' | 'id' | 'ru' | 'tr' | 'zh';

/**
 * The structured result returned by `classifyIntent()`.
 * Both fields are always present; `language` defaults to `'en'` on any parse failure.
 */
export interface IntentResult {
  intent: MessageIntent;
  language: SupportedLanguage;
  quranRequest: QuranRequest | null;
}

interface GeminiTtsResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        inlineData?: {
          data?: string;
          mimeType?: string;
        };
      }>;
    };
  }>;
}

/**
 * Sanitizes Gemini model text output by stripping internal thinking artifacts
 * (`tool_code` blocks, `thought` monologues, Python print statements, etc.).
 */
export function sanitizeModelOutput(text: string): string {
  if (!text) return '';
  let cleaned = text;

  // 1. Fenced tool_code / python blocks
  cleaned = cleaned.replace(/```(?:tool_code|python)?[\s\S]*?```/gi, '');

  // 2. Un-fenced tool_code blocks & lines
  cleaned = cleaned.replace(/(?:^|\n)tool_code\s*\n\s*print\(default_api[\s\S]*?(?=\bthought\b|\n[A-Z\u00C0-\u024F\u0980-\u09FF\u0600-\u06FF\u0400-\u04FF]|$)/gi, '');
  cleaned = cleaned.replace(/(?:^|\n)tool_code\s*\n[^\n]*/gi, '');

  // 3. Thought monologue: if text starts with thought, strip thought lines & internal monologues
  if (/^\s*(?:tool_code\s*\n)*thought\b/i.test(cleaned)) {
    // Remove "thought" keyword
    cleaned = cleaned.replace(/^\s*(?:tool_code\s*\n)*thought\s*\n?/i, '');

    // Strip internal monologue sentences until the answer transition
    cleaned = cleaned.replace(
      /^[\s\S]*?\b(?:Indonesian|Bengali|Arabic|Turkish|English|Spanish|French|Russian|Chinese|language)\.\s*/i,
      '',
    );

    // If double newline separates thought from answer
    cleaned = cleaned.replace(/^(?:The user|I need|I also|After getting|I will|I must|Let's|First|Next|I should)[\s\S]*?\n\n/gi, '');
  }

  // Cleanup leftover header lines
  cleaned = cleaned.replace(/^\s*(?:tool_code|thought)\s*\n?/gi, '');

  return cleaned.trim();
}

@Injectable()
export class GeminiService {
  private readonly logger = new Logger(GeminiService.name);
  private readonly chatModel: string;
  private readonly ttsModel: string;
  private readonly embeddingModel: string;
  private readonly intentModel: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly mcpService: McpService,
    private readonly geminiKeyService: GeminiKeyService,
  ) {
    this.chatModel =
      this.configService.get<string>('gemini.chatModel') ?? 'gemini-3.5-flash-lite';
    this.ttsModel =
      this.configService.get<string>('gemini.ttsModel') ?? 'gemini-2.5-flash-preview-tts';
    this.embeddingModel =
      this.configService.get<string>('gemini.embeddingModel') ?? 'gemini-embedding-001';
    this.intentModel =
      this.configService.get<string>('gemini.intentModel') ?? 'gemini-2.5-flash';
  }

  /** Fetch next available key from DB; fall back to .env */
  private async nextKey(): Promise<{ id: string | null; apiKey: string }> {
    try {
      const row = await this.geminiKeyService.getNextKey();
      if (row) return row;
    } catch (error) {
      this.logger.warn(`Unable to read DB Gemini key — falling back to .env GEMINI_API_KEY: ${(error as Error).message}`);
    }

    const envKey = this.configService.get<string>('gemini.apiKey');
    if (envKey) {
      this.logger.warn('All DB keys exhausted — falling back to .env GEMINI_API_KEY');
      return { id: null, apiKey: envKey };
    }
    throw new HttpException('No Gemini API keys available', HttpStatus.SERVICE_UNAVAILABLE);
  }

  async translateKhutbahAudio(input: {
    audio: Buffer;
    durationMs: number;
    overlapDurationMs: number;
    targetLanguage: TargetLanguage;
    context: { previousArabic: string; unfinishedArabic: string };
    config: KhutbahConfig;
    attempt?: number;
    cancellation?: AbortSignal;
  }) {
    const { config, audio, durationMs, overlapDurationMs, targetLanguage, context, attempt = 1, cancellation } = input;
    if (cancellation?.aborted) throw new KhutbahProviderError('provider_interrupted');
    const target = describeKhutbahLanguage(targetLanguage);
    const detector = await getKhutbahLanguageDetector().catch(() => {
      throw new KhutbahProviderError('provider_configuration');
    });
    let keyTimer: ReturnType<typeof setTimeout> | undefined;
    const { apiKey } = await Promise.race([
      this.nextKey().catch(() => { throw new KhutbahProviderError('provider_configuration'); }),
      new Promise<never>((_resolve, reject) => {
        keyTimer = setTimeout(() => reject(new KhutbahProviderError('provider_timeout')), 4_000);
      }),
    ]).finally(() => clearTimeout(keyTimer));
    if (cancellation?.aborted) throw new KhutbahProviderError('provider_interrupted');
    const timeout = AbortSignal.timeout(config.requestTimeoutMs);
    const signal = cancellation ? AbortSignal.any([cancellation, timeout]) : timeout;
    const generationConfig: GenerationConfig & { thinkingConfig: { thinkingLevel: KhutbahConfig['thinkingLevel'] } } = {
      temperature: config.temperature,
      candidateCount: 1,
      maxOutputTokens: 4096,
      responseMimeType: 'application/json',
      responseSchema: khutbahResponseSchema,
      thinkingConfig: { thinkingLevel: config.thinkingLevel },
    };
    const model = new GoogleGenerativeAI(apiKey).getGenerativeModel({
      model: config.model,
      systemInstruction: [
        KHUTBAH_TRANSLATION_PROMPT_V1,
        `Write every translation field in ${target.name} (${target.code}), including quotations and revisions. Use natural names and terms in the target writing system. Keep short phrases together with adjacent speech when possible. Preserve the Arabic in the arabic and unfinishedArabic fields.`,
        attempt > 1 ? `Before returning JSON, check each translation sentence. Rewrite any sentence that isn't in ${target.name} (${target.code}).` : '',
      ].filter(Boolean).join('\n'),
      generationConfig,
    });
    const { response } = await model.generateContent([{ text: JSON.stringify({
      targetLanguage: target.name, targetLanguageCode: target.code, context, overlapDurationMs,
      durationMs: Math.ceil(durationMs),
    }) }, {
      inlineData: { mimeType: 'audio/wav', data: audio.toString('base64') },
    }], { signal }).catch((error: unknown) => {
      if (cancellation?.aborted) throw new KhutbahProviderError('provider_interrupted');
      throw classifyKhutbahProviderError(error, timeout);
    });

    const usage = readKhutbahUsage(response.usageMetadata);
    const version = (response as typeof response & { modelVersion?: string }).modelVersion;
    const finish = response.candidates?.[0]?.finishReason;
    if (response.promptFeedback?.blockReason ||
        ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII'].includes(finish ?? '')) {
      throw new KhutbahProviderError('provider_blocked', usage, version);
    }
    if (finish === 'MAX_TOKENS') throw new KhutbahProviderError('provider_truncated', usage, version);
    if (finish !== 'STOP') throw new KhutbahProviderError('provider_invalid_output', usage, version);

    let result: GeminiKhutbahResponse;
    try {
      result = parseKhutbahOutput(response.text(), durationMs);
    } catch {
      throw new KhutbahProviderError('provider_invalid_output', usage, version);
    }

    for (const segment of result.segments) {
      const matches = await matchesKhutbahTargetLanguage(segment.translation, target, detector).catch(() => {
        throw new KhutbahProviderError('provider_configuration', usage, version);
      });
      if (!matches) throw new KhutbahProviderError('provider_language_mismatch', usage, version);
    }
    return { result, usage, version };
  }

  private isRateLimitError(err: unknown): boolean {
    const msg = (err as Error)?.message ?? '';
    return msg.includes('429') || msg.toLowerCase().includes('rate limit') || msg.toLowerCase().includes('quota');
  }

  /**
   * Classifies the intent of a user message using the main Gemini model (`gemini-2.5-flash`).
   * Using the full model ensures robust multilingual understanding — lightweight models
   * were found to misclassify greetings and identity questions in non-English languages.
   *
   * Returns an `IntentResult` with:
   *   - `intent`   — one of 7 labels (see `MessageIntent`)
   *   - `language` — ISO-639-1 code of the detected message language (one of the 9 supported codes)
   *
   * On any error (network, rate-limit, parse failure) it logs a warning and returns
   * `{ intent: 'general', language: 'en', quranRequest: null }` so the main chat path is never blocked.
   */
  async classifyIntent(message: string): Promise<IntentResult> {
    const VALID_INTENTS: MessageIntent[] = [
      'quran_recitation',
      'quran_text',
      'prayer_time',
      'hijri_calendar',
      'greeting',
      'off_topic',
      'general',
    ];
    const VALID_LANGUAGES: SupportedLanguage[] = ['ar', 'bn', 'en', 'es', 'fr', 'id', 'ru', 'tr', 'zh'];
    const FALLBACK: IntentResult = { intent: 'general', language: 'en', quranRequest: null };

    const systemPrompt = [
      'You are an intent classification engine for an Islamic assistant chatbot called Noor AI.',
      'Given the user message, return a JSON object with intent, language, and quranRequest.',
      '',
      'INTENT — choose exactly one:',
      '  - quran_recitation : ONLY when the user asks to play, hear, or recite an identified Quranic passage (tilawah/qirat/قراءة).',
      '                       A target may be a Surah, Ayah/range, named verse such as Ayatul Kursi,',
      '                       or a recognizable Quranic dua title/phrase. Do not require the words "Surah" or "Ayah".',
      '                       Examples: "Play Surah Yasin", "Recite Ayatul Kursi", or "Play the dua of Yunus".',
      '                       Reciter recommendations, supported-reciter questions, or listening/memorization preferences',
      '                       without a specific passage are general, even if they mention hearing Quran often.',
      '                       A generic request to play Quran without identifying a passage is general.',
      '  - quran_text       : user requests Quran passage text (display/show/write/list/read without sound).',
      '  - prayer_time      : user asks for salah, namaz, or prayer times in any language',
      '  - hijri_calendar   : user asks about Hijri dates, Ramadan, Eid, Shawwal, Dhul Hijjah, or calendar conversion',
      '  - greeting         : ONLY pure social greetings and simple opener questions.',
      '                       INCLUDES: hello, hi, hey, salam, السلام عليكم, আস্সালামু আলাইকুম,',
      '                       merhaba, bonjour, hola, привет, 你好, and equivalents in any language.',
      '                       INCLUDES: "who are you?", "what is your name?", "introduce yourself",',
      '                       "how are you?", "how are you doing?", "what\'s up?", small talk.',
      '                       Bengali: "তুমি কে?", "কেমন আছেন?", "আপনার নাম কি?"',
      '                       Arabic: "من أنت؟", "ما اسمك؟", "كيف حالك؟"',
      '                       DOES NOT include questions needing a real answer:',
      '                       "where does your knowledge come from?", "what are your limitations?",',
      '                       "how do you work?", "what can you NOT do?", "are you accurate?",',
      '                       "কোথা থেকে তোমার জ্ঞান আসে?", "তুমি কী কী পারো না?" — these are general.',
      '  - off_topic        : question has ZERO plausible Islamic angle — e.g. "What is 2+2?",',
      '                       "Write Python code", "Who won the football match?", "What is the weather?",',
      '                       "Tell me a joke", "Write a movie script"',
      '  - general          : EVERYTHING ELSE — including:',
      '                       • Any question with a plausible Islamic dimension (afterlife, Jannah, ethics, history)',
      '                       • Questions about Noor AI that need a real answer beyond a simple intro:',
      '                         "where does your knowledge come from?", "what are your limitations?",',
      '                         "how do you work?", "what is your knowledge source?", "can you make mistakes?",',
      '                         "are you always accurate?", "what topics can you help with?"',
      '                       • "ki kora jai ekhane?", "what can I ask you?", capability deep-dives',
      '                       • Reciter availability or recommendation questions without a requested passage are general.',
      '                       • ANY borderline case — when in doubt, use general.',
      '',
      'LANGUAGE — detect the language the user wrote in and map it to one of:',
      '  ar (Arabic), bn (Bengali), en (English), es (Spanish), fr (French),',
      '  id (Indonesian/Malay), ru (Russian), tr (Turkish), zh (Chinese).',
      '  If it does not match any, use "en".',
      '',
      'QURAN REQUEST EXTRACTION:',
      '  Return quranRequest: null for topics, reciter recommendations, and non-passage questions.',
      '  For a specific passage request, explanation of a passage, or playback/display with a missing target, return:',
      '  {mode:"text"|"audio"|"both",target:null|{kind:"surah_name"|"surah_number"|"named_passage",value:"verbatim target"},',
      '   ayahs:{kind:"all"}|{kind:"range",start:number,end:number}|{kind:"last",count:number},needsExplanation:boolean}.',
      '  Display/show/write/list -> text. Play/listen/hear/recite -> audio only if playback is requested.',
      '  Read without a clear request for sound defaults to text. Explicit text plus playback -> both.',
      '  Negated audio does not authorize playback. Mentioning audio or a reciter is not a playback request.',
      '  Extract the supplied passage name VERBATIM from this message. Do not correct, replace, or map it to a surah number.',
      '  surah_number is only for an explicit Surah/chapter number, never a verse count or an inferred number.',
      '  Unknown names are still targets. Never infer Al-Fatihah from first seven ayahs.',
      '  Omit command words and generic Surah/dua labels from target values, except a named alias such as dua of Yunus.',
      '  First N -> range 1..N. Single ayah N -> range N..N. Last N -> last count N. No range -> all.',
      '  Always include ayahs.kind, start, end, and count. Use null for unused fields.',
      '  range example: {kind:"range",start:1,end:7,count:null}. Both endpoints are mandatory.',
      '  all example: {kind:"all",start:null,end:null,count:null}.',
      '  last example: {kind:"last",start:null,end:null,count:2}.',
      '  Remove grammatical suffixes from a name only when the remaining target is still a literal substring of the message.',
      '  Preserve invalid ranges, including fractions, for server validation; do not round, clamp, reorder, or silently fix numbers.',
      '  needsExplanation is true for meaning, tafsir, ruling, evidence, virtues, or explanation.',
      '  Use general intent when needsExplanation is true; otherwise text -> quran_text, audio/both -> quran_recitation.',
      '  Generic Play Quran may stay general, but must carry an audio quranRequest with target:null.',
      '  Examples:',
      '  Display the first 7 Ayats of Allah -> text, surah_name Allah, range 1..7.',
      '  Show the first seven ayahs of Al-Fatihah -> text, surah_name Al-Fatihah, range 1..7.',
      '  Recite the first seven ayahs of Al-Fatihah -> audio, surah_name Al-Fatihah, range 1..7.',
      '  Show Al-Fatihah, do not play audio -> text, surah_name Al-Fatihah, all.',
      '  Play Quran -> audio, target:null, all.',
      '  Show verses about Allah -> general, quranRequest:null (topic search).',
      '  Recite Ayatul Kursi -> audio, named_passage Ayatul Kursi, all.',
      '  Play Surah Yasin -> audio, surah_name Yasin, all.',
      '  Show Surah 2 ayah 255 -> text, surah_number 2, range 255..255.',
      '',
      'Rules:',
      '  • Return ONLY the JSON object with intent, language, quranRequest.',
      '  • No explanation, no markdown, no extra keys.',
    ].join('\n');

    const totalKeys = (await this.geminiKeyService.getStats()).total || 1;

    for (let attempt = 0; attempt < totalKeys + 1; attempt++) {
      let id: string | null = null;
      try {
        const key = await this.nextKey();
        id = key.id;

        const model = new GoogleGenerativeAI(key.apiKey).getGenerativeModel({
          model: this.intentModel,
          systemInstruction: systemPrompt,
          generationConfig: {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            responseMimeType: 'application/json' as any,
            responseSchema: {
              type: 'object' as any,
              properties: {
                intent: {
                  type: 'string' as any,
                  enum: VALID_INTENTS,
                },
                language: {
                  type: 'string' as any,
                  enum: VALID_LANGUAGES,
                },
                quranRequest: {
                  type: 'object', nullable: true,
                  properties: {
                    mode: { type: 'string', enum: ['text', 'audio', 'both'] },
                    needsExplanation: { type: 'boolean' },
                    target: {
                      type: 'object', nullable: true,
                      properties: {
                        kind: { type: 'string', enum: ['surah_name', 'surah_number', 'named_passage'] },
                        value: { type: 'string' },
                      },
                      required: ['kind', 'value'],
                    },
                    ayahs: {
                      type: 'object',
                      properties: {
                        kind: { type: 'string', enum: ['all', 'range', 'last'] },
                        start: { type: 'number', nullable: true },
                        end: { type: 'number', nullable: true },
                        count: { type: 'number', nullable: true },
                      },
                      required: ['kind', 'start', 'end', 'count'],
                    },
                  },
                  required: ['mode', 'target', 'ayahs', 'needsExplanation'],
                },
              },
              required: ['intent', 'language', 'quranRequest'],
            } as any,
            temperature: 0,
          },
        });

        const result = await model.generateContent(message);
        const raw = result.response.text().trim();
        const parsed = JSON.parse(raw) as { intent?: string; language?: string; quranRequest?: unknown };

        const intent = (VALID_INTENTS as string[]).includes(parsed?.intent ?? '')
          ? (parsed.intent as MessageIntent)
          : null;
        const language = (VALID_LANGUAGES as string[]).includes(parsed?.language ?? '')
          ? (parsed.language as SupportedLanguage)
          : 'en';

        if (!intent) {
          this.logger.warn(`classifyIntent: unexpected intent "${String(parsed?.intent)}" — falling back to general`);
          return { intent: 'general', language, quranRequest: null };
        }

        const quranRequest = parseQuranRequest(parsed.quranRequest, message);
        if (!quranRequest && (intent === 'quran_recitation' || intent === 'quran_text')) {
          throw new Error('Quran intent requires structured request information');
        }
        return {
          intent: quranRequest && !quranRequest.needsExplanation
            ? quranRequest.mode === 'text' ? 'quran_text' : 'quran_recitation'
            : intent,
          language, quranRequest,
        };
      } catch (err) {
        if (this.isRateLimitError(err) && id) {
          this.logger.warn(`Intent key ${id.slice(0, 8)}… rate-limited, rotating...`);
          await this.geminiKeyService.markRateLimited(id);
          continue;
        }
        this.logger.warn(`classifyIntent failed: ${(err as Error).message} — falling back to general`);
        return FALLBACK;
      }
    }

    this.logger.warn('classifyIntent: all keys exhausted — falling back to general');
    return FALLBACK;
  }

  async generateEmbedding(text: string): Promise<number[]> {
    const totalKeys = (await this.geminiKeyService.getStats()).total || 1;
    let lastError: Error = new Error('No keys tried');

    for (let attempt = 0; attempt < totalKeys + 1; attempt++) {
      const { id, apiKey } = await this.nextKey();

      try {
        const model = new GoogleGenerativeAI(apiKey).getGenerativeModel({
          model: this.embeddingModel,
        });
        const result = await model.embedContent({
          content: { parts: [{ text }], role: 'user' },
          outputDimensionality: 768,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any);
        return result.embedding.values;
      } catch (err) {
        lastError = err as Error;
        if (this.isRateLimitError(err) && id) {
          this.logger.warn(`Embedding key ${id.slice(0, 8)}… rate-limited, rotating...`);
          await this.geminiKeyService.markRateLimited(id);
        } else {
          break;
        }
      }
    }

    this.logger.error(`Embedding generation failed: ${lastError.message}`);
    throw new HttpException('Embedding service unavailable', HttpStatus.SERVICE_UNAVAILABLE);
  }

  async generateSpeech(text: string): Promise<Buffer> {
    const totalKeys = (await this.geminiKeyService.getStats()).total || 1;
    let lastError: Error = new Error('No keys tried');

    for (let attempt = 0; attempt < totalKeys + 1; attempt++) {
      const { id, apiKey } = await this.nextKey();

      try {
        return await this.generateSpeechWithKey(text, apiKey);
      } catch (err) {
        lastError = err as Error;
        if (this.isRateLimitError(err) && id) {
          this.logger.warn(`TTS key ${id.slice(0, 8)}... rate-limited, rotating...`);
          await this.geminiKeyService.markRateLimited(id);
        } else {
          break;
        }
      }
    }

    this.logger.error(`Speech generation failed: ${lastError.message}`);
    throw new HttpException('Speech service unavailable', HttpStatus.BAD_GATEWAY);
  }

  private async generateSpeechWithKey(text: string, apiKey: string): Promise<Buffer> {
    const isBengali = /[\u0980-\u09FF]/.test(text);
    const voiceName = isBengali ? 'Kore' : 'Puck';
    const languageInstruction = isBengali
      ? 'Read aloud in a warm, natural Bangladeshi Bengali voice. Do not read Markdown symbols or formatting.'
      : 'Read aloud in a clear, natural English voice. Do not read Markdown symbols or formatting.';

    const response = await axios.post<GeminiTtsResponse>(
      `https://generativelanguage.googleapis.com/v1beta/models/${this.ttsModel}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        contents: [
          {
            parts: [
              {
                text: `${languageInstruction}\n\n${text}`,
              },
            ],
          },
        ],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName,
              },
            },
          },
        },
      },
      {
        headers: { 'Content-Type': 'application/json' },
      },
    );

    const inlineData = response.data.candidates?.[0]?.content?.parts?.find(
      (part) => part.inlineData?.data,
    )?.inlineData;

    if (!inlineData?.data) {
      throw new Error('Gemini TTS response did not include audio data');
    }

    const audioBuffer = Buffer.from(inlineData.data, 'base64');
    if (inlineData.mimeType?.includes('wav')) return audioBuffer;

    return this.wrapPcmInWav(audioBuffer);
  }

  private wrapPcmInWav(
    pcmBuffer: Buffer,
    sampleRate = 24000,
    channels = 1,
    bitsPerSample = 16,
  ): Buffer {
    const byteRate = (sampleRate * channels * bitsPerSample) / 8;
    const blockAlign = (channels * bitsPerSample) / 8;
    const header = Buffer.alloc(44);

    header.write('RIFF', 0);
    header.writeUInt32LE(36 + pcmBuffer.length, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(byteRate, 28);
    header.writeUInt16LE(blockAlign, 32);
    header.writeUInt16LE(bitsPerSample, 34);
    header.write('data', 36);
    header.writeUInt32LE(pcmBuffer.length, 40);

    return Buffer.concat([header, pcmBuffer]);
  }

  async runAgenticLoop(
    systemPrompt: string,
    history: GeminiMessage[],
    tools: GeminiTool[],
    context?: ToolExecutionContext,
  ): Promise<AgenticLoopResult> {
    const totalKeys = (await this.geminiKeyService.getStats()).total || 1;
    let lastError: Error = new Error('No keys tried');

    for (let attempt = 0; attempt < totalKeys + 1; attempt++) {
      const { id, apiKey } = await this.nextKey();
      try {
        let text = '';
        const media: unknown[] = [];
        for await (const event of this.runTurnsWithKey(
          systemPrompt, history, tools, apiKey, false, context,
        )) {
          if (event.type === 'chunk') text += event.text;
          else media.push(event.media);
        }
        return { text, media: media.length ? media : undefined };
      } catch (err) {
        lastError = err as Error;
        if (this.isRateLimitError(err) && id) {
          this.logger.warn(`Chat key ${id.slice(0, 8)}… rate-limited, rotating...`);
          await this.geminiKeyService.markRateLimited(id);
        } else {
          break;
        }
      }
    }

    this.logger.error(`Agentic loop failed: ${lastError.message}`);
    throw new HttpException('Chat service unavailable', HttpStatus.BAD_GATEWAY);
  }

  async *runAgenticLoopStream(
    systemPrompt: string,
    history: GeminiMessage[],
    tools: GeminiTool[],
    context?: ToolExecutionContext,
  ): AsyncGenerator<AgenticStreamEvent> {
    const totalKeys = (await this.geminiKeyService.getStats()).total || 1;
    let lastError: Error = new Error('No keys tried');

    for (let attempt = 0; attempt < totalKeys + 1; attempt++) {
      const { id, apiKey } = await this.nextKey();
      try {
        yield* this.runTurnsWithKey(systemPrompt, history, tools, apiKey, true, context);
        return;
      } catch (err) {
        lastError = err as Error;
        if (this.isRateLimitError(err) && id) {
          this.logger.warn(`Stream key ${id.slice(0, 8)}… rate-limited, rotating...`);
          await this.geminiKeyService.markRateLimited(id);
        } else {
          break;
        }
      }
    }

    this.logger.error(`Agentic loop stream failed: ${lastError.message}`);
    throw new HttpException('Chat service unavailable', HttpStatus.BAD_GATEWAY);
  }

  private async readAgentTurn(
    model: GenerativeModel,
    contents: Content[],
    streaming: boolean,
  ): Promise<AgentPart[]> {
    if (!streaming) {
      const { response } = await model.generateContent({ contents });
      response.text(); // Surface blocked responses through the SDK helper.
      return response.candidates?.[0]?.content?.parts ?? [];
    }

    const { stream, response } = await model.generateContentStream({ contents });
    // The raw stream preserves part metadata. Observe rejections from the SDK's
    // parallel aggregate promise while letting the iterator surface stream errors.
    void response.catch(() => undefined);

    const parts: AgentPart[] = [];
    for await (const chunk of stream) {
      chunk.text(); // Surface blocked responses before executing tools.
      parts.push(...(chunk.candidates?.[0]?.content?.parts ?? []));
    }
    return parts;
  }

  private async *runTurnsWithKey(
    systemPrompt: string,
    history: GeminiMessage[],
    tools: GeminiTool[],
    apiKey: string,
    streaming: boolean,
    context?: ToolExecutionContext,
  ): AsyncGenerator<AgenticStreamEvent> {
    const allowedTools = tools.filter(
      (tool) => tool.name !== 'get_quran_recitation' || canPlayQuran(context),
    );
    const allowedNames = new Set(allowedTools.map((tool) => tool.name));
    const functionDeclarations: FunctionDeclaration[] = allowedTools.map(
      ({ name, description, parameters }) => ({
        name,
        description,
        parameters: parameters as unknown as FunctionDeclaration['parameters'],
      }),
    );

    const model = new GoogleGenerativeAI(apiKey).getGenerativeModel({
      model: this.chatModel,
      systemInstruction: systemPrompt,
      ...(functionDeclarations.length > 0 && {
        tools: [{ functionDeclarations }],
        toolConfig: { functionCallingConfig: { mode: FunctionCallingMode.AUTO } },
      }),
    });

    const firstUser = history.findIndex((message) => message.role === 'user');
    if (firstUser < 0) throw new Error('Gemini history requires a user turn');

    const contents: Content[] = history.slice(firstUser).map(({ role, parts }) => ({
      role,
      parts: parts.map((part): Part => {
        if (part.functionCall) return { functionCall: part.functionCall };
        if (part.functionResponse) return { functionResponse: part.functionResponse };
        return { text: part.text ?? '' };
      }),
    }));

    const maxToolRounds = 10;
    for (let round = 0; ; round++) {
      const parts = await this.readAgentTurn(model, contents, streaming);
      const calls = parts.flatMap((part) => part.functionCall ? [part.functionCall] : []);

      if (calls.length === 0) {
        const chunks = parts.flatMap((part) => part.thought || !part.text ? [] : [part.text]);
        const rawText = chunks.join('');
        const text = sanitizeModelOutput(rawText);
        if (text) {
          for (const chunk of text === rawText ? chunks : [text]) {
            yield { type: 'chunk', text: chunk };
          }
        }
        return;
      }

      if (round === maxToolRounds) throw new Error('Max tool iterations reached');

      const results = await Promise.all(
        calls.map(async ({ name, args, id }) => {
          const allowed = allowedNames.has(name);
          this.logger.log(`Tool call: ${name}; allowed=${allowed}`);
          const result = allowed
            ? await this.mcpService.executeTool(name, (args ?? {}) as Record<string, string>, context)
            : { error: `Tool is not allowed for this turn: ${name}` };
          const part: Part = {
            functionResponse: {
              name,
              ...(id ? { id } : {}),
              response: { result: JSON.stringify(result) },
            },
          };
          return { part, media: this.extractToolMedia(result) };
        }),
      );

      // Keep each original model part, including signatures and empty text,
      // immediately before the results for its function calls.
      contents.push(
        { role: 'model', parts },
        { role: 'user', parts: results.map(({ part }) => part) },
      );

      for (const { media } of results) {
        if (media) yield { type: 'media', media };
      }
    }
  }

  private extractToolMedia(toolResult: unknown): unknown | null {
    if (
      toolResult &&
      typeof toolResult === 'object' &&
      'media' in toolResult &&
      (toolResult as { media?: unknown }).media
    ) {
      return (toolResult as { media: unknown }).media;
    }

    return null;
  }
}

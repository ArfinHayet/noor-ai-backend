import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GoogleGenerativeAI } from '@google/generative-ai';
import axios from 'axios';
import {
  RagService,
  HadithSearchResult,
} from '../rag/rag.service';
import { GeminiKeyService } from '../rag/services/gemini-key.service';
import { QURAN_AUDIO_RECITER } from './quran-audio.constants';
import { SURAH_VERSE_COUNTS } from './quran-catalog';
import {
  canPlayQuran, QuranPassageResult, QuranRequest, QuranResolution,
  quranPassageResolver, ResolvedQuranPassage, ToolExecutionContext,
} from './quran-request';
import { localizedSurahName, quranClarificationReply, quranLabels } from './quran-replies';

interface PrayerTimesResponse {
  data: {
    timings: Record<string, string>;
  };
}

interface AladhanDate {
  date: string;
  format: string;
  day: string;
  weekday: {
    en: string;
    ar: string;
  };
  month: {
    number: number;
    en: string;
    ar: string;
  };
  year: string;
  designation: {
    abbreviated: string;
    expanded: string;
  };
  holidays?: string[];
}

interface AladhanDatePair {
  readable: string;
  timestamp: string;
  gregorian: AladhanDate;
  hijri: AladhanDate;
}

interface HijriCalendarResponse {
  data: AladhanDatePair | AladhanDatePair[];
}

interface HijriCalendarResult {
  source: string;
  note: string;
  today?: AladhanDatePair;
  gregorianToHijri?: AladhanDatePair;
  hijriToGregorian?: AladhanDatePair;
  hijriMonthCalendar?: Array<{
    gregorian: AladhanDate;
    hijri: AladhanDate;
  }>;
  eidDates?: {
    hijriYear: string;
    eidAlFitr: AladhanDatePair;
    eidAlAdha: AladhanDatePair;
  };
}

interface QuranResult {
  reference: string;
  arabicName: string;
  text_ar: string;
  translation: string;
  tafsir?: string;
}

interface HadithResult {
  reference: string;
  narrator: string | null;
  text_ar: string;
  text_en: string | null;
  grade: string | null;
}

interface NotFoundResult {
  found: false;
  message: string;
}

interface ErrorResult {
  error: string;
}

interface QuranRecitationMedia {
  type: 'quran_recitation';
  surahNumber: number;
  surahName: string;
  reciterName: string;
  audioUrl: string;
  source: string;
  startAyah?: number | null;
  endAyah?: number | null;
  audioUrls?: string[];
}

interface QuranRecitationResult {
  reply: string;
  media?: QuranRecitationMedia;
}

interface QuranTafsirMedia {
  type: 'quran_tafsir';
  surahNumber: number;
  surahName: string;
  startAyah?: number | null;
  endAyah?: number | null;
  isLarge: boolean;
}

interface QuranTafsirResult {
  reply: string;
  media?: QuranTafsirMedia;
}

type ToolResult =
  | QuranPassageResult
  | QuranResult[]
  | HadithResult[]
  | Record<string, string>
  | HijriCalendarResult
  | QuranRecitationResult
  | QuranTafsirResult
  | NotFoundResult
  | ErrorResult;

function getGlobalAyahNumber(surahNumber: number, ayahNumber: number): number {
  let globalNumber = 0;
  for (let i = 0; i < surahNumber - 1; i++) {
    globalNumber += SURAH_VERSE_COUNTS[i];
  }
  return globalNumber + ayahNumber;
}

function getRecitationReply(
  surahName: string,
  reciterName: string,
  startAyah: number | null,
  endAyah: number | null,
  language: string,
): string {
  const isRange = startAyah !== null && endAyah !== null && startAyah !== endAyah;
  const isSingle = startAyah !== null && (endAyah === null || startAyah === endAyah);

  const translations: Record<string, { full: string; single: string; range: string }> = {
    en: {
      full: `Here is Surah ${surahName} recited by ${reciterName}.`,
      single: `Here is Ayah ${startAyah} of Surah ${surahName} recited by ${reciterName}.`,
      range: `Here are Ayahs ${startAyah} to ${endAyah} of Surah ${surahName} recited by ${reciterName}.`,
    },
    bn: {
      full: `${reciterName}-এর কণ্ঠে সূরা ${surahName} তিলাওয়াত শুনুন।`,
      single: `${reciterName}-এর কণ্ঠে সূরা ${surahName}-এর ${startAyah} নং আয়াত তিলাওয়াত শুনুন।`,
      range: `${reciterName}-এর কণ্ঠে সূরা ${surahName}-এর ${startAyah} থেকে ${endAyah} নং আয়াত তিলাওয়াত শুনুন।`,
    },
    ar: {
      full: `إليك سورة ${surahName} بتلاوة ${reciterName}.`,
      single: `إليك الآية ${startAyah} من سورة ${surahName} بتلاوة ${reciterName}.`,
      range: `إليك الآيات من ${startAyah} إلى ${endAyah} من سورة ${surahName} بتلاوة ${reciterName}.`,
    },
    tr: {
      full: `İşte ${reciterName} tarafından okunan ${surahName} Suresi.`,
      single: `İşte ${reciterName} tarafından okunan ${surahName} Suresi ${startAyah}. ayet.`,
      range: `İşte ${reciterName} tarafından okunan ${surahName} Suresi ${startAyah} ile ${endAyah} arası ayetler.`,
    },
    id: {
      full: `Berikut Surah ${surahName} yang dilantunkan oleh ${reciterName}.`,
      single: `Berikut Ayat ${startAyah} dari Surah ${surahName} yang dilantunkan oleh ${reciterName}.`,
      range: `Berikut Ayat ${startAyah} hingga ${endAyah} dari Surah ${surahName} yang dilantunkan oleh ${reciterName}.`,
    },
    es: {
      full: `Aquí está la Sura ${surahName} recitada por ${reciterName}.`,
      single: `Aquí está la Aleya ${startAyah} de la Sura ${surahName} recitada por ${reciterName}.`,
      range: `Aquí están las Aleyas ${startAyah} a ${endAyah} de la Sura ${surahName} recitada por ${reciterName}.`,
    },
    fr: {
      full: `Voici la sourate ${surahName} récitée par ${reciterName}.`,
      single: `Voici le verset ${startAyah} de la sourate ${surahName} récité par ${reciterName}.`,
      range: `Voici les versets ${startAyah} à ${endAyah} de la sourate ${surahName} récités par ${reciterName}.`,
    },
    ru: {
      full: `Вот сура ${surahName} в чтении ${reciterName}.`,
      single: `Вот аят ${startAyah} суры ${surahName} в чтении ${reciterName}.`,
      range: `Вот аяты с ${startAyah} по ${endAyah} суры ${surahName} в чтении ${reciterName}.`,
    },
    zh: {
      full: `这是由 ${reciterName} 诵读的 ${surahName}。`,
      single: `这是由 ${reciterName} 诵读的 ${surahName} 第 ${startAyah} 节。`,
      range: `这是由 ${reciterName} 诵读的 ${surahName} 第 ${startAyah} 至 ${endAyah} 节。`,
    },
  };

  const t = translations[language] ?? translations['en'];
  if (isRange) return t.range;
  if (isSingle) return t.single;
  return t.full;
}

@Injectable()
export class McpService {
  private readonly logger = new Logger(McpService.name);
  private readonly embeddingModelName: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly ragService: RagService,
    private readonly geminiKeyService: GeminiKeyService,
  ) {
    this.embeddingModelName =
      this.configService.get<string>('gemini.embeddingModel') ?? 'gemini-embedding-001';
  }

  private isRateLimitError(err: unknown): boolean {
    const msg = (err as Error)?.message ?? '';
    return msg.includes('429') || msg.toLowerCase().includes('rate limit') || msg.toLowerCase().includes('quota');
  }

  private async getGeminiApiKey(): Promise<{ id: string | null; apiKey: string }> {
    try {
      const row = await this.geminiKeyService.getNextKey();
      if (row) return row;
    } catch (error) {
      this.logger.warn(`Unable to read DB Gemini key, using fallback key if available: ${(error as Error).message}`);
    }

    const apiKey = this.configService.get<string>('gemini.apiKey');
    if (!apiKey) throw new Error('No Gemini API keys available');
    return { id: null, apiKey };
  }

  /**
   * Embed text with automatic key rotation on 429 errors.
   * Tries each available key once before giving up.
   */
  private async embedWithRotation(text: string): Promise<number[]> {
    const stats = await this.geminiKeyService.getStats();
    const maxAttempts = (stats.total || 1) + 1;
    let lastError: Error = new Error('No keys tried');

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const { id, apiKey } = await this.getGeminiApiKey();

      try {
        const model = new GoogleGenerativeAI(apiKey).getGenerativeModel({
          model: this.embeddingModelName,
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
          this.logger.warn(`MCP embed key ${id.slice(0, 8)}… rate-limited, rotating...`);
          await this.geminiKeyService.markRateLimited(id);
        } else {
          break;
        }
      }
    }

    throw lastError;
  }

  async executeTool(
    toolName: string,
    toolInput: Record<string, string>,
    context?: ToolExecutionContext,
  ): Promise<ToolResult> {
    switch (toolName) {
      case 'search_quran_by_topic':
        return this.searchQuranByTopic(toolInput.keyword, toolInput.language);
      case 'search_hadith_by_topic':
        return this.searchHadithByTopic(toolInput.keyword, toolInput.collection);
      case 'get_prayer_times':
        return this.getPrayerTimes(toolInput.city, toolInput.country);
      case 'get_hijri_calendar':
        return this.getHijriCalendar(toolInput);
      case 'get_quran_recitation': {
        if (!canPlayQuran(context) || context?.quran?.resolution.status !== 'resolved') {
          this.logger.warn('Blocked Quran audio call: no validated playback authorization');
          return { error: 'Quran playback requires an explicit audio request and a validated passage.' };
        }
        return this.getQuranRecitation(
          context.quran.resolution.passage,
          context.language ?? toolInput.language ?? 'en',
          context.quran.request.ayahs.kind === 'all' && context.quran.request.target?.kind !== 'named_passage',
        );
      }
      case 'get_quran_passage': {
        if (context?.quran?.resolution.status !== 'resolved') {
          return { error: 'An exact Quran passage requires a validated user target.' };
        }
        return this.getQuranPassage(context.quran.resolution.passage, context.language ?? toolInput.language ?? 'en');
      }
      case 'get_tafsir':
        return this.getTafsir(toolInput, context);
      default:
        return { error: `Unknown tool: ${toolName}` };
    }
  }

  private buildQuranAudioUrlForAyah(surahNumber: number, ayahNumber: number): string {
    const globalNumber = getGlobalAyahNumber(surahNumber, ayahNumber);
    return `https://cdn.islamic.network/quran/audio/${QURAN_AUDIO_RECITER.bitrate}/${QURAN_AUDIO_RECITER.edition}/${globalNumber}.mp3`;
  }

  private buildQuranAudioUrl(surahNumber: number): string {
    return `https://cdn.islamic.network/quran/audio-surah/${QURAN_AUDIO_RECITER.bitrate}/${QURAN_AUDIO_RECITER.edition}/${surahNumber}.mp3`;
  }

  private getQuranRecitation(
    passage: ResolvedQuranPassage,
    language: string,
    fullSurah: boolean,
  ): QuranRecitationResult {
    const { surahNumber, surahName, startAyah, endAyah } = passage;
    // Named passages may be supplied under a surah-name extraction too.
    fullSurah = fullSurah && startAyah === 1 && endAyah === SURAH_VERSE_COUNTS[surahNumber - 1];
    const reciterName = QURAN_AUDIO_RECITER.name;
    const audioUrls = fullSurah ? undefined : Array.from(
      { length: endAyah - startAyah + 1 },
      (_, index) => this.buildQuranAudioUrlForAyah(surahNumber, startAyah + index),
    );
    return {
      reply: getRecitationReply(
        localizedSurahName(surahNumber, language), reciterName,
        fullSurah ? null : startAyah, fullSurah ? null : endAyah, language,
      ),
      media: {
        type: 'quran_recitation', surahNumber, surahName, reciterName,
        audioUrl: fullSurah ? this.buildQuranAudioUrl(surahNumber) : audioUrls![0],
        ...(audioUrls ? { audioUrls, startAyah, endAyah } : {}),
        source: QURAN_AUDIO_RECITER.source,
      },
    };
  }

  private async getQuranPassage(
    passage: ResolvedQuranPassage,
    language: string,
  ): Promise<QuranPassageResult | QuranRecitationResult | ErrorResult> {
    const labels = quranLabels(language);
    try {
      const rows = await this.ragService.getQuranPassage(
        passage.surahNumber, passage.startAyah, passage.endAyah, language,
      );
      const complete = rows.length === passage.endAyah - passage.startAyah + 1
        && rows.every((row, index) => row.chapter_number === passage.surahNumber
          && row.verse_number === passage.startAyah + index && !!row.text_ar?.trim());
      if (!complete) return { reply: labels.unavailable };
      const verses = rows.map((row) => ({
        ayahNumber: row.verse_number, text_ar: row.text_ar, translation: row.translation,
      }));
      const reply = verses.map((verse) => {
        const reference = `${localizedSurahName(passage.surahNumber, language)} (${passage.surahNumber}:${verse.ayahNumber})`;
        const translation = language === 'ar' ? '' :
          `\n\n${labels.translation}: ${verse.translation?.trim() || labels.missingTranslation}`;
        return `**${reference}**\n\n${verse.text_ar}${translation}`;
      }).join('\n\n');
      return { reply, passage, verses };
    } catch (error) {
      this.logger.warn(`Exact Quran lookup failed: ${(error as Error).message}`);
      return { reply: labels.unavailable };
    }
  }

  private resolveTafsirInput(input: Record<string, string>, context?: ToolExecutionContext): {
    request: QuranRequest; resolution: QuranResolution;
  } {
    if (context?.quran) return context.quran;
    const request: QuranRequest = {
      mode: 'text', needsExplanation: true,
      target: input.surahName ? { kind: 'surah_name', value: input.surahName }
        : input.surahNumber ? { kind: 'surah_number', value: input.surahNumber } : null,
      ayahs: input.startAyah !== undefined || input.endAyah !== undefined
        ? { kind: 'range', start: Number(input.startAyah ?? input.endAyah), end: Number(input.endAyah ?? input.startAyah) }
        : { kind: 'all' },
    };
    return { request, resolution: quranPassageResolver.resolve(request) };
  }

  private async searchQuranByTopic(
    keyword: string,
    language = 'en',
  ): Promise<QuranResult[] | NotFoundResult | ErrorResult> {
    try {
      const embedding = await this.embedWithRotation(keyword);
      const verses = await this.ragService.searchQuranVerses(embedding, language, 5);

      if (verses.length === 0) {
        return { found: false, message: `No verses found in database for: ${keyword}` };
      }

      const results = await Promise.all(
        verses.map(async (v) => {
          let tafsirText: string | undefined;
          try {
            const tafsirs = await this.ragService.getQuranTafsir(v.chapter_number, v.verse_number, v.verse_number);
            if (tafsirs?.length > 0) {
              tafsirText = tafsirs[0].text_plain || tafsirs[0].text_html?.replace(/<[^>]+>/g, '')?.trim() || undefined;
            }
          } catch (dbErr) {
            this.logger.warn(
              `Failed to fetch tafsir for Surah ${v.chapter_number} Ayah ${v.verse_number}: ${(dbErr as Error).message}`,
            );
          }

          return {
            reference: `Surah ${v.chapter_name} (${v.chapter_number}:${v.verse_number})`,
            arabicName: v.chapter_name,
            text_ar: v.text_ar,
            translation: v.translation ?? v.text_ar,
            tafsir: tafsirText,
          };
        }),
      );

      return results;
    } catch (error) {
      this.logger.warn(`Quran search failed for "${keyword}": ${(error as Error).message}`);
      return { error: `Failed to search Quran: ${(error as Error).message}` };
    }
  }

  private async searchHadithByTopic(
    keyword: string,
    collection?: string,
  ): Promise<HadithResult[] | NotFoundResult | ErrorResult> {
    try {
      const embedding = await this.embedWithRotation(keyword);
      const results: HadithSearchResult[] = await this.ragService.searchHadiths(
        embedding,
        collection,
        5,
      );

      if (results.length === 0) {
        return { found: false, message: `No hadith found in local database for: ${keyword}` };
      }

      return results.map((h) => ({
        reference: `${h.collection_name} Hadith #${h.hadith_number}${
          h.chapter_name ? ` — ${h.chapter_name}` : ''
        }`,
        narrator: h.narrator_en,
        text_ar: h.text_ar,
        text_en: h.text_en,
        grade: h.grade,
      }));
    } catch (error) {
      this.logger.warn(`Hadith search failed for "${keyword}": ${(error as Error).message}`);
      return { error: `Failed to search Hadith: ${(error as Error).message}` };
    }
  }

  private async getPrayerTimes(
    city: string,
    country: string,
  ): Promise<Record<string, string> | ErrorResult> {
    try {
      const url = `https://api.aladhan.com/v1/timingsByCity?city=${encodeURIComponent(city)}&country=${encodeURIComponent(country)}&school=1`;
      const response = await axios.get<PrayerTimesResponse>(url);
      return response.data.data.timings;
    } catch (error) {
      this.logger.warn(
        `Prayer times lookup failed for ${city}, ${country}: ${(error as Error).message}`,
      );
      return { error: `Failed to get prayer times: ${(error as Error).message}` };
    }
  }

  private getTodayGregorianDate(): string {
    const now = new Date();
    const day = String(now.getDate()).padStart(2, '0');
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const year = now.getFullYear();

    return `${day}-${month}-${year}`;
  }

  private getApiAdjustmentParam(adjustment?: string): string {
    const numericAdjustment = Number(adjustment ?? 0);

    if (!Number.isInteger(numericAdjustment) || numericAdjustment < -2 || numericAdjustment > 2) {
      return '0';
    }

    return String(numericAdjustment);
  }

  private async convertGregorianToHijri(
    gregorianDate: string,
    adjustment: string,
  ): Promise<AladhanDatePair> {
    const response = await axios.get<HijriCalendarResponse>(
      `https://api.aladhan.com/v1/gToH?date=${encodeURIComponent(gregorianDate)}&adjustment=${encodeURIComponent(adjustment)}`,
    );

    return response.data.data as AladhanDatePair;
  }

  private async convertHijriToGregorian(
    hijriDate: string,
    adjustment: string,
  ): Promise<AladhanDatePair> {
    const response = await axios.get<HijriCalendarResponse>(
      `https://api.aladhan.com/v1/hToG?date=${encodeURIComponent(hijriDate)}&adjustment=${encodeURIComponent(adjustment)}`,
    );

    return response.data.data as AladhanDatePair;
  }

  private async getHijriMonthCalendar(
    hijriMonth: string,
    hijriYear: string,
    adjustment: string,
  ): Promise<HijriCalendarResult['hijriMonthCalendar']> {
    const response = await axios.get<HijriCalendarResponse>(
      `https://api.aladhan.com/v1/hToGCalendar/${encodeURIComponent(hijriMonth)}/${encodeURIComponent(hijriYear)}?adjustment=${encodeURIComponent(adjustment)}`,
    );
    const dates = response.data.data as AladhanDatePair[];

    return dates.map((date) => ({
      gregorian: date.gregorian,
      hijri: date.hijri,
    }));
  }

  private isValidDateString(date?: string): date is string {
    return Boolean(date && /^\d{2}-\d{2}-\d{4}$/.test(date));
  }

  private isValidNumberString(value?: string): value is string {
    return Boolean(value && /^\d+$/.test(value));
  }

  private async getHijriCalendar(
    input: Record<string, string>,
  ): Promise<HijriCalendarResult | ErrorResult> {
    const adjustment = this.getApiAdjustmentParam(input.adjustment);

    try {
      const gregorianDate = this.isValidDateString(input.gregorianDate)
        ? input.gregorianDate
        : this.getTodayGregorianDate();
      const gregorianToHijri = await this.convertGregorianToHijri(gregorianDate, adjustment);
      const result: HijriCalendarResult = {
        source: 'NoorAi Hijri Calendar',
        note: 'NoorAi Hijri dates are calculated mathematically. Local moon-sighting authorities may differ by one day.',
        gregorianToHijri,
      };

      if (!input.gregorianDate) {
        result.today = gregorianToHijri;
      }

      if (this.isValidDateString(input.hijriDate)) {
        result.hijriToGregorian = await this.convertHijriToGregorian(input.hijriDate, adjustment);
      }

      const hijriYear = this.isValidNumberString(input.hijriYear)
        ? input.hijriYear
        : gregorianToHijri.hijri.year;

      result.eidDates = {
        hijriYear,
        eidAlFitr: await this.convertHijriToGregorian(`01-10-${hijriYear}`, adjustment),
        eidAlAdha: await this.convertHijriToGregorian(`10-12-${hijriYear}`, adjustment),
      };

      if (this.isValidNumberString(input.hijriMonth)) {
        result.hijriMonthCalendar = await this.getHijriMonthCalendar(
          input.hijriMonth,
          hijriYear,
          adjustment,
        );
      }

      return result;
    } catch (error) {
      this.logger.warn(`Hijri calendar lookup failed: ${(error as Error).message}`);
      return { error: `Failed to get Hijri calendar: ${(error as Error).message}` };
    }
  }

  private async getTafsir(input: Record<string, string>, context?: ToolExecutionContext): Promise<QuranTafsirResult | ErrorResult> {
    try {
      const language = context?.language ?? (input.language?.trim() || 'en');

      const { request, resolution } = this.resolveTafsirInput(input, context);
      if (resolution.status !== 'resolved') {
        return { reply: quranClarificationReply(request, resolution, language) };
      }
      const { surahNumber, startAyah, endAyah } = resolution.passage;
      const surah = {
        surah_number: surahNumber,
        name_en: resolution.passage.surahName,
        name_bn: localizedSurahName(surahNumber, 'bn'),
      };

      const count = endAyah - startAyah + 1;

      // Fetch Tafsir records
      const tafsirs = await this.ragService.getQuranTafsir(surahNumber, startAyah, endAyah);
      if (tafsirs.length === 0) {
        return {
          reply: language === 'bn'
            ? `সূরা ${surah.name_bn}-এর আয়াত ${startAyah} থেকে ${endAyah}-এর জন্য কোনো তাফসীর পাওয়া যায়নি।`
            : `No Tafsir found for Surah ${surah.name_en} (Ayahs ${startAyah}-${endAyah}) in the database.`,
        };
      }

      const isLarge = count >= 10;
      const nameLocalized = language === 'bn' ? surah.name_bn : surah.name_en;

      if (!isLarge) {
        // Return full Tafsir content directly (formatted simply as text)
        let fullContent = '';
        for (const t of tafsirs) {
          const plainText = t.text_plain || t.text_html.replace(/<[^>]+>/g, '').trim() || '';
          fullContent += `Ayah ${t.verse_number}:\n${plainText}\n\n`;
        }

        const intro = language === 'bn'
          ? `সূরা ${nameLocalized} (আয়াত ${startAyah}-${endAyah})-এর তাফসীর:\n\n`
          : `Tafsir of Surah ${nameLocalized} (Ayahs ${startAyah}-${endAyah}):\n\n`;

        return {
          reply: `${intro}${fullContent.trim()}`,
          media: {
            type: 'quran_tafsir',
            surahNumber: surah.surah_number,
            surahName: surah.name_en,
            startAyah,
            endAyah,
            isLarge: false,
          },
        };
      } else {
        // large surah or range: select 20 rows and summarize using AI in target language
        const L = tafsirs.length;
        const selectedTafsirs: typeof tafsirs = [];
        if (L <= 20) {
          selectedTafsirs.push(...tafsirs);
        } else {
          const step = (L - 1) / 19;
          for (let i = 0; i < 20; i++) {
            const idx = Math.round(i * step);
            if (tafsirs[idx]) {
              selectedTafsirs.push(tafsirs[idx]);
            }
          }
        }

        // Build summary input text
        const selectedTexts = selectedTafsirs
          .map((t) => `Ayah ${t.verse_number}: ${t.text_plain || t.text_html.replace(/<[^>]+>/g, '').trim()}`)
          .join('\n\n');

        // Summarize via Gemini
        const summary = await this.summarizeTafsir(
          surah.name_en,
          startAyah,
          endAyah,
          selectedTexts,
          language,
        );

        return {
          reply: summary,
          media: {
            type: 'quran_tafsir',
            surahNumber: surah.surah_number,
            surahName: surah.name_en,
            startAyah,
            endAyah,
            isLarge: true,
          },
        };
      }
    } catch (error) {
      this.logger.warn(`Tafsir lookup failed: ${(error as Error).message}`);
      return {
        error: `Failed to get Tafsir: ${(error as Error).message}`,
      };
    }
  }

  private async summarizeTafsir(
    surahName: string,
    startAyah: number,
    endAyah: number,
    text: string,
    language: string,
  ): Promise<string> {
    const prompt =
      `You are an expert Islamic scholar.\n` +
      `Below is a representative subset of Tafsir (commentary) text for Surah ${surahName} (Ayahs ${startAyah} to ${endAyah}).\n` +
      `Your task is to summarize the core themes, messages, lessons, and explanation of these verses in a clear, structured, and informative manner.\n` +
      `Generate the ENTIRE summary in the requested language: ${language}.\n\n` +
      `Representative Tafsir text:\n${text}`;

    const modelName = this.configService.get<string>('gemini.chatModel') ?? 'gemini-2.5-flash';
    const maxAttempts = (await this.geminiKeyService.getStats()).total || 1;
    let lastError: Error = new Error('No keys tried');

    for (let attempt = 0; attempt < maxAttempts + 1; attempt++) {
      const { id, apiKey } = await this.getGeminiApiKey();

      try {
        const model = new GoogleGenerativeAI(apiKey).getGenerativeModel({ model: modelName });
        const response = await model.generateContent(prompt);
        return response.response.text();
      } catch (error) {
        lastError = error as Error;
        if (this.isRateLimitError(error) && id) {
          this.logger.warn(`MCP Tafsir summarizer key ${id.slice(0, 8)}… rate-limited, rotating...`);
          await this.geminiKeyService.markRateLimited(id);
        } else {
          break;
        }
      }
    }

    throw lastError;
  }
}

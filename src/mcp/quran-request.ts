import { QURAN_SURAHS, QuranSurah } from './quran-catalog';

export type QuranOutputMode = 'text' | 'audio' | 'both';
export type QuranTarget = {
  kind: 'surah_name' | 'surah_number' | 'named_passage';
  value: string;
};
export type QuranAyahSelection =
  | { kind: 'all' }
  | { kind: 'range'; start: number; end: number }
  | { kind: 'last'; count: number };

export interface QuranRequest {
  mode: QuranOutputMode;
  target: QuranTarget | null;
  ayahs: QuranAyahSelection;
  needsExplanation: boolean;
}

export interface ResolvedQuranPassage {
  surahNumber: number;
  surahName: string;
  startAyah: number;
  endAyah: number;
}

export type QuranResolution =
  | { status: 'resolved'; passage: ResolvedQuranPassage }
  | {
      status: 'clarification';
      reason: 'missing_target' | 'unknown_target' | 'ambiguous_target';
      requestedTarget: string | null;
    }
  | { status: 'invalid_range'; maxAyahs: number };

export interface ToolExecutionContext {
  quran: { request: QuranRequest; resolution: QuranResolution } | null;
  language?: string;
}

export interface QuranPassageResult {
  reply: string;
  passage: ResolvedQuranPassage;
  verses: Array<{ ayahNumber: number; text_ar: string; translation: string | null }>;
}

interface NamedQuranPassage {
  aliases: readonly string[];
  surahNumber: number;
  startAyah: number;
  endAyah: number;
}

export const NAMED_QURAN_PASSAGES: readonly NamedQuranPassage[] = [
  {
    aliases: ['Ayat al-Kursi', 'Ayatul Kursi', 'Ayat ul Kursi', 'آية الكرسي', 'আয়াতুল কুরসি'],
    surahNumber: 2, startAyah: 255, endAyah: 255,
  },
  {
    aliases: ['Amanar Rasulu', 'আমানার রাসুলু'],
    surahNumber: 2, startAyah: 285, endAyah: 286,
  },
  {
    aliases: ['Rabbana atina fid-dunya hasanah'],
    surahNumber: 2, startAyah: 201, endAyah: 201,
  },
  {
    aliases: ['dua of Yunus', 'Dua Yunus', 'দোয়া ইউনুস', 'دعاء يونس'],
    surahNumber: 21, startAyah: 87, endAyah: 87,
  },
];

export function normalizePassageName(value: string): string {
  return value.normalize('NFKD').toLowerCase()
    // Bengali vowel signs are meaningful: removing every Unicode mark would
    // collapse আল-ফাতিহা (Al-Fatihah) and আল-ফাতহ (Al-Fath) into the same key.
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .replace(/[\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06ed\u0640]/gu, '')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
}

export function normalizeRequestText(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

export function normalizeDigits(value: string): string {
  return value.replace(/[০-৯٠-٩۰-۹]/g, (digit) => {
    const code = digit.charCodeAt(0);
    const base = code >= 0x09e6 ? 0x09e6 : code >= 0x06f0 ? 0x06f0 : 0x0660;
    return String(code - base);
  });
}

/** Validate the model's extraction, including verbatim provenance of the target. */
export function parseQuranRequest(value: unknown, message: string): QuranRequest | null {
  if (value === null) return null;
  if (!value || typeof value !== 'object') throw new Error('Invalid Quran request');
  const request = value as Record<string, unknown>;
  if (!['text', 'audio', 'both'].includes(String(request.mode))
      || typeof request.needsExplanation !== 'boolean') {
    throw new Error('Invalid Quran output mode');
  }
  let target: QuranTarget | null = null;
  if (request.target !== null) {
    if (!request.target || typeof request.target !== 'object') throw new Error('Invalid Quran target');
    const candidate = request.target as Record<string, unknown>;
    if (!['surah_name', 'surah_number', 'named_passage'].includes(String(candidate.kind))
        || typeof candidate.value !== 'string' || !candidate.value.trim()
        || !normalizeRequestText(message).includes(normalizeRequestText(candidate.value))) {
      throw new Error('Quran target must occur in the current user message');
    }
    if (candidate.kind === 'surah_number') {
      const number = normalizeDigits(candidate.value.trim());
      if (!/^\d+$/.test(number)) throw new Error('Invalid explicit surah number');
      // Require an explicit chapter marker, rather than treating an ayah count as a chapter.
      const chapterMention = new RegExp(
        `(?:surah|surat|sura|chapter|সূরা|সুরা|سورة|sure|sourate|сура|суры)\\s*`
        + `(?:(?:number|no\\.?|নং|নম্বর|رقم|numéro|número|nomor|номер|numara)\\s*)?`
        + `#?\\s*${number}(?![\\p{L}\\p{N}])`, 'iu',
      );
      const normalizedMessage = normalizeDigits(normalizeRequestText(message));
      const chineseChapter = new RegExp(`第\\s*${number}\\s*章`, 'u');
      const numericReference = new RegExp(`(?:^|[\\s(])${number}\\s*:\\s*\\d+`, 'u');
      if (!(chapterMention.test(normalizedMessage) || chineseChapter.test(normalizedMessage) || numericReference.test(normalizedMessage))) {
        throw new Error('Surah number must be explicitly identified as a chapter');
      }
    }
    target = { kind: candidate.kind as QuranTarget['kind'], value: candidate.value.trim() };
  }
  if (!request.ayahs || typeof request.ayahs !== 'object') throw new Error('Invalid ayah selection');
  const selection = request.ayahs as Record<string, unknown>;
  let ayahs: QuranAyahSelection;
  if (selection.kind === 'all') ayahs = { kind: 'all' };
  else if (selection.kind === 'range' && typeof selection.start === 'number' && Number.isFinite(selection.start)
      && typeof selection.end === 'number' && Number.isFinite(selection.end)) {
    ayahs = { kind: 'range', start: selection.start as number, end: selection.end as number };
  } else if (selection.kind === 'last' && typeof selection.count === 'number' && Number.isFinite(selection.count)) {
    ayahs = { kind: 'last', count: selection.count as number };
  } else throw new Error('Invalid ayah selection');
  let mode = request.mode as QuranOutputMode;
  // Conservative override for explicit English display commands. The classifier
  // handles multilingual semantics; this guard can only remove audio permission.
  const positiveCommands = message.replace(
    /\b(?:do\s+not|don't|never)\s+(?:play|recite|read\s+aloud|read\s+out\s+loud)(?:\s+audio)?/giu,
    '',
  );
  const positiveAudio = /\b(?:play|recite|listen|hear)\b/iu.test(positiveCommands)
    || /\bread\b[^.!?\n]*\b(?:aloud|out\s+loud)\b/iu.test(positiveCommands);
  const textCommand = /^\s*(?:please\s+)?(?:display|show|write|list|read)\b/iu.test(message);
  const negatedAudio = /\b(?:do\s+not|don't|never)\s+(?:play|recite|read\s+aloud)/iu.test(message)
    || /\b(?:without|no)\s+audio\b/iu.test(message);
  if (!positiveAudio && (textCommand || negatedAudio)) mode = 'text';
  return { mode, target, ayahs, needsExplanation: request.needsExplanation };
}

export function isValidAyahRange(start: number, end: number, maxAyahs: number): boolean {
  return Number.isInteger(start) && Number.isInteger(end)
    && start >= 1 && end >= start && end <= maxAyahs;
}

/** A catalog lookup, never a topic/similarity search. */
export class QuranPassageResolver {
  private readonly names = new Map<string, QuranSurah[]>();
  private readonly passages = new Map<string, NamedQuranPassage[]>();

  constructor(
    private readonly catalog: readonly QuranSurah[] = QURAN_SURAHS,
    namedPassages: readonly NamedQuranPassage[] = NAMED_QURAN_PASSAGES,
  ) {
    const add = <T>(index: Map<string, T[]>, name: string, item: T) => {
      const key = normalizePassageName(name);
      if (!key) throw new Error('Empty Quran catalog key');
      const existing = index.get(key) ?? [];
      if (!existing.includes(item)) existing.push(item);
      index.set(key, existing);
    };
    for (const surah of catalog) {
      for (const name of [surah.name_en, surah.name_bn, surah.name_ar, ...surah.aliases]) add(this.names, name, surah);
    }
    for (const passage of namedPassages) {
      for (const name of passage.aliases) add(this.passages, name, passage);
    }
  }

  resolve(request: QuranRequest): QuranResolution {
    const target = request.target;
    const clarification = (reason: 'missing_target' | 'unknown_target' | 'ambiguous_target'): QuranResolution => ({
      status: 'clarification', reason, requestedTarget: target?.value ?? null,
    });
    if (!target) return clarification('missing_target');
    let surah: QuranSurah | undefined;
    let named: NamedQuranPassage | undefined;
    if (target.kind === 'surah_number') {
      const digits = normalizeDigits(target.value);
      surah = /^\d+$/.test(digits) ? this.catalog.find((row) => row.surah_number === Number(digits)) : undefined;
    } else {
      const key = normalizePassageName(target.value);
      const names = this.names.get(key) ?? [];
      const passages = this.passages.get(key) ?? [];
      if (names.length + passages.length > 1) return clarification('ambiguous_target');
      surah = names[0];
      named = passages[0];
      if (named) surah = this.catalog.find((row) => row.surah_number === named!.surahNumber);
    }
    if (!surah) return clarification('unknown_target');
    let start = named?.startAyah ?? 1;
    let end = named?.endAyah ?? surah.verseCount;
    if (request.ayahs.kind === 'range') {
      start = request.ayahs.start;
      end = request.ayahs.end;
    } else if (request.ayahs.kind === 'last') {
      if (!Number.isInteger(request.ayahs.count) || request.ayahs.count < 1) return { status: 'invalid_range', maxAyahs: surah.verseCount };
      start = surah.verseCount - request.ayahs.count + 1;
      end = surah.verseCount;
    }
    if (!isValidAyahRange(start, end, surah.verseCount)) return { status: 'invalid_range', maxAyahs: surah.verseCount };
    if (named && (start !== named.startAyah || end !== named.endAyah)) return clarification('ambiguous_target');
    return { status: 'resolved', passage: {
      surahNumber: surah.surah_number, surahName: surah.name_en, startAyah: start, endAyah: end,
    } };
  }
}

export const quranPassageResolver = new QuranPassageResolver();

export function canPlayQuran(context?: ToolExecutionContext): boolean {
  const quran = context?.quran;
  return !!quran && quran.resolution.status === 'resolved'
    && (quran.request.mode === 'audio' || quran.request.mode === 'both');
}

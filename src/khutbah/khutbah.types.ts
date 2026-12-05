export const KHUTBAH_TARGET_LANGUAGE_CODES = ['bn', 'en', 'ur'] as const;
export type TargetLanguage = typeof KHUTBAH_TARGET_LANGUAGE_CODES[number];

export interface TranslationSegment {
  id: string;
  sequence: number;
  startTimeMs: number;
  endTimeMs: number;
  arabic: string;
  translation: string;
  status: 'provisional' | 'final' | 'unclear';
  isIncomplete: boolean;
  createdAt: string;
}

export interface Gap {
  firstSequence: number;
  lastSequence: number;
  startTimeMs: number;
  endTimeMs: number;
  reason: 'silence' | 'interrupted' | 'queue_overflow' | 'upload_failed';
}

export interface Usage {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  audioInputTokens: number | null;
  textInputTokens: number | null;
  outputTokens: number | null;
  thinkingTokens: number | null;
  totalTokens: number | null;
}

export interface ChunkResult {
  sessionId: string;
  sequence: number;
  segments: TranslationSegment[];
  gaps?: Gap[];
  usage?: Usage;
  processingTimeMs?: number;
}

export interface GeminiSegment {
  arabic: string;
  translation: string;
  startOffsetMs: number;
  endOffsetMs: number;
  isIncomplete: boolean;
  isUnclear: boolean;
  isOverlapCandidate: boolean;
  completesPrevious: boolean;
}

export interface GeminiKhutbahResponse {
  containsSpeech: boolean;
  segments: GeminiSegment[];
  unfinishedArabic: string;
}

export interface Continuity {
  recent: TranslationSegment[];
  provisional?: TranslationSegment;
  unfinishedArabic: string;
}

export const emptyContinuity: Continuity = { recent: [], unfinishedArabic: '' };

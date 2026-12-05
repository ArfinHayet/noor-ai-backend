import { randomUUID } from 'node:crypto';
import { ChunkDto } from './khutbah.dto';
import { Continuity, emptyContinuity, GeminiKhutbahResponse, GeminiSegment, TranslationSegment } from './khutbah.types';

export function normalizeArabic(text: string): string {
  return text.normalize('NFKC')
    .replace(/[\p{M}\u0640]/gu, '')
    .replace(/[أإآٱ]/gu, 'ا')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function geminiContext(context: Continuity) {
  const unfinishedArabic = context.unfinishedArabic.slice(0, 512);
  const available = 1200 - unfinishedArabic.length;
  return {
    previousArabic: context.recent.map(segment => segment.arabic).join('\n').slice(-available),
    unfinishedArabic,
  };
}

export function closeProvisional(context: Continuity): TranslationSegment[] {
  return context.provisional ? [{ ...context.provisional, status: 'unclear' }] : [];
}

function duplicatePrefix(segments: GeminiSegment[], previous: TranslationSegment[], chunk: ChunkDto): number {
  if (!chunk.overlapDurationMs) return 0;
  const overlapEnd = chunk.startTimeMs + chunk.overlapDurationMs;
  for (let length = Math.min(segments.length, previous.length); length > 0; length--) {
    const prior = previous.slice(-length);
    const next = segments.slice(0, length);
    const samePairs = next.every((candidate, index) => {
      const old = prior[index];
      return old.status === 'final' && old.startTimeMs >= chunk.startTimeMs && old.endTimeMs <= overlapEnd &&
        candidate.isOverlapCandidate && !candidate.isIncomplete && !candidate.isUnclear && !candidate.completesPrevious &&
        candidate.endOffsetMs <= chunk.overlapDurationMs &&
        chunk.startTimeMs + candidate.startOffsetMs < old.endTimeMs &&
        chunk.startTimeMs + candidate.endOffsetMs > old.startTimeMs &&
        Boolean(normalizeArabic(old.arabic)) && normalizeArabic(candidate.arabic) === normalizeArabic(old.arabic);
    });
    if (samePairs && normalizeArabic(prior.map(s => s.arabic).join(' ')).split(' ').length >= 3) return length;
  }
  return 0;
}

export function reconcileContinuity(
  previous: Continuity,
  output: GeminiKhutbahResponse,
  chunk: ChunkDto,
  continuous: boolean,
): { segments: TranslationSegment[]; context: Continuity } {
  const context = continuous ? previous : emptyContinuity;
  const segments = continuous ? [] : closeProvisional(previous);
  if (!output.containsSpeech) return { segments: [...segments, ...closeProvisional(context)], context: emptyContinuity };

  const candidates = output.segments.slice(duplicatePrefix(output.segments, context.recent, chunk));
  const first = candidates[0];
  const unfinished = normalizeArabic(context.unfinishedArabic);
  const completedArabic = normalizeArabic(first?.arabic ?? '');
  const carriesPrevious = Boolean(
    context.provisional && unfinished && first?.completesPrevious &&
    (completedArabic === unfinished || completedArabic.startsWith(unfinished + ' ')),
  );
  if (!carriesPrevious && candidates.length) segments.push(...closeProvisional(context));
  if (!candidates.length) return { segments, context };

  const nextSegments = candidates.map((candidate, index): TranslationSegment => {
    const revision = carriesPrevious && index === 0 ? context.provisional : undefined;
    const startTimeMs = revision?.startTimeMs ?? chunk.startTimeMs + candidate.startOffsetMs;
    return {
      id: revision?.id ?? randomUUID(),
      sequence: revision?.sequence ?? chunk.sequence,
      startTimeMs,
      endTimeMs: Math.max(startTimeMs + 1, Math.min(chunk.endTimeMs, chunk.startTimeMs + candidate.endOffsetMs)),
      arabic: candidate.arabic,
      translation: candidate.translation,
      status: candidate.isIncomplete ? 'provisional' : candidate.isUnclear ? 'unclear' : 'final',
      isIncomplete: candidate.isIncomplete,
      createdAt: revision?.createdAt ?? new Date().toISOString(),
    };
  });
  const provisional = nextSegments.find(segment => segment.isIncomplete);
  return {
    segments: [...segments, ...nextSegments],
    context: {
      recent: [...context.recent, ...nextSegments.filter(segment => segment.status === 'final')].slice(-2),
      provisional,
      unfinishedArabic: provisional ? output.unfinishedArabic : '',
    },
  };
}

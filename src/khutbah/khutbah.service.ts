import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { GeminiService } from '../gemini/gemini.service';
import { TurnstileService } from '../common/services/turnstile.service';
import { canonicalIp, KhutbahHttpError, ipQuotaKey, ownsSession, refQuotaKey } from './khutbah-access';
import { wavDurationMs } from './khutbah-audio';
import { ADMIN_ARCHIVE_NOTICE_VERSION, DRAIN_MS, KhutbahConfig, MAX_SEQUENCE, SAMPLE_RATE, TRANSCRIPT_RETENTION_MS } from './khutbah.config';
import { closeProvisional, geminiContext, reconcileContinuity } from './khutbah-continuity';
import { ChunkDto, CreateSessionDto, GapDto } from './khutbah.dto';
import { estimateKhutbahCost, KhutbahProviderError } from './khutbah-gemini';
import { ChunkResult, Continuity, emptyContinuity, KHUTBAH_TARGET_LANGUAGE_CODES, TargetLanguage, Usage } from './khutbah.types';

interface Session {
  id: string;
  owner_hash: Buffer;
  ip_key: string;
  ref_key: string | null;
  quota_reserved_until_ms: number;
  target_language: TargetLanguage;
  state: 'active' | 'completed' | 'cancelled' | 'expired';
  capture_until: Date;
  created_at: Date;
  expires_at: Date;
  ended_at: Date | null;
  retained_until: Date | null;
  admin_archive_until: Date | null;
  retain_transcript: boolean;
  next_sequence: number;
  last_end_ms: number;
  last_was_audio: boolean;
  context: Continuity | null;
  unresolved_id: string | null;
  processed_audio_ms: number;
  processed_chunks: number;
  provider_attempts: number;
  known_input_tokens: string;
  known_output_tokens: string;
  known_thinking_tokens: string;
  known_total_tokens: string;
  known_audio_tokens: string;
  known_text_tokens: string;
  known_cached_tokens: string;
  estimated_usd: string;
  usage_partial: boolean;
}

interface Chunk {
  state: 'processing' | 'retryable' | 'failed' | 'completed' | 'gap';
  fingerprint: string;
  lease_id: string | null;
  lease_until: Date | null;
  attempt_count: number;
  result: ChunkResult | null;
  terminal_error: string | null;
}

interface Claim {
  id: string;
  target: TargetLanguage;
  context: Continuity;
  continuous: boolean;
  duration: number;
  attempt: number;
  reservedAudioMs: number;
}

const DAY_MS = 86_400_000;

function utcDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}
function secondsToDayEnd(now = Date.now()): number {
  return Math.ceil((DAY_MS - now % DAY_MS) / 1000);
}
function fail(code: string, status: number, retryAfter?: number): never {
  throw new KhutbahHttpError(code, status, retryAfter);
}
function fingerprint(value: unknown, audio?: Buffer): string {
  const hash = createHash('sha256').update(JSON.stringify(value));
  if (audio) hash.update(audio);
  return hash.digest('hex');
}

@Injectable()
export class KhutbahService {
  readonly config: KhutbahConfig;
  private readonly logger = new Logger(KhutbahService.name);

  constructor(
    config: ConfigService,
    private readonly db: DataSource,
    private readonly turnstile: TurnstileService,
    private readonly gemini: GeminiService,
  ) {
    this.config = config.getOrThrow<KhutbahConfig>('khutbah');
  }

  async owner(id: string, hash: Buffer, db: DataSource | EntityManager = this.db, lock = false): Promise<Session> {
    const [session]: Session[] = await db.query(
      'SELECT * FROM khutbah.sessions WHERE id = $1' + (lock ? ' FOR UPDATE' : ''), [id],
    );
    if (!session || !ownsSession(session.owner_hash, hash)) return fail('session_not_found', 404);
    return session;
  }

  private sessionView(session: Session) {
    const expired = session.state === 'active' && session.expires_at.getTime() <= Date.now();
    return {
      sessionId: session.id,
      status: expired ? 'expired' : session.state,
      sourceLanguage: 'ar',
      targetLanguage: session.target_language,
      captureUntil: session.capture_until.toISOString(),
      expiresAt: session.expires_at.toISOString(),
      startedAt: session.created_at.toISOString(),
      endedAt: session.ended_at?.toISOString(),
      nextSequence: session.next_sequence,
      unresolvedSegmentId: session.unresolved_id ?? (expired ? session.context?.provisional?.id : undefined),
      retainTranscript: session.retain_transcript,
      retainedUntil: session.retained_until?.toISOString(),
      usage: {
        processedAudioMs: session.processed_audio_ms,
        processedChunks: session.processed_chunks,
        providerAttempts: session.provider_attempts,
        inputTokens: Number(session.known_input_tokens), outputTokens: Number(session.known_output_tokens),
        thinkingTokens: Number(session.known_thinking_tokens), totalTokens: Number(session.known_total_tokens),
        audioInputTokens: Number(session.known_audio_tokens), textInputTokens: Number(session.known_text_tokens),
        cachedInputTokens: Number(session.known_cached_tokens), estimatedUsd: Number(session.estimated_usd),
        partial: session.usage_partial,
      },
    };
  }

  publicConfig() {
    const {
      chunkDurationMs, overlapDurationMs, maxSessionMinutes, maxQueueDurationMs, maxRetries,
      maxWavBytes, requestTimeoutMs, silenceDetection, transcriptPersistence,
    } = this.config;
    return {
      sampleRate: SAMPLE_RATE, maxSequence: MAX_SEQUENCE, maxConcurrentRequests: 1, drainDurationMs: DRAIN_MS,
      chunkDurationMs, overlapDurationMs, maxSessionMinutes, maxQueueDurationMs, maxRetries,
      maxWavBytes, requestTimeoutMs, silenceDetection, transcriptPersistence,
      targetLanguageCodes: KHUTBAH_TARGET_LANGUAGE_CODES,
      adminArchiveNoticeVersion: this.config.adminArchiveEnabled ? ADMIN_ARCHIVE_NOTICE_VERSION : null,
    };
  }

  private matchesCreation(session: Session, dto: CreateSessionDto, hash: Buffer, refKey: string) {
    if (!ownsSession(session.owner_hash, hash)) return fail('session_not_found', 404);
    if (session.target_language !== dto.targetLanguage || session.retain_transcript !== !!dto.retainTranscript ||
        (session.ref_key && session.ref_key !== refKey)) {
      return fail('session_conflict', 409);
    }
    return { ...this.sessionView(session), config: this.publicConfig() };
  }

  private async lockQuota(tx: EntityManager, ipKey: string, day: string) {
    await tx.query('INSERT INTO khutbah.ip_quota (ip_key, day) VALUES ($1, $2) ON CONFLICT DO NOTHING', [ipKey, day]);
    const [quota]: { starts: number; reserved_ms: number; provider_attempts: number }[] = await tx.query(
      'SELECT starts, reserved_ms, provider_attempts FROM khutbah.ip_quota WHERE ip_key=$1 AND day=$2 FOR UPDATE',
      [ipKey, day],
    );
    return quota;
  }

  private captureDurationMs(session: Session) {
    return Math.min(this.config.maxSessionMinutes * 60_000,
      session.capture_until.getTime() - session.created_at.getTime());
  }

  private async chargeQuota(tx: EntityManager, session: Session, currentIpKey: string, debit: number, providerAttempt: boolean) {
    if (debit === 0 && !providerAttempt) return;
    const keys = [...new Set([session.ip_key, currentIpKey, ...(session.ref_key ? [session.ref_key] : [])])].sort();
    const now = Date.now();
    const day = utcDay(now);
    for (const key of keys) {
      const quota = await this.lockQuota(tx, key, day);
      if (quota.reserved_ms + debit > this.config.dailyMinuteLimit * 60_000 ||
          (providerAttempt && quota.provider_attempts >= this.config.dailyAttemptLimit)) {
        return fail('daily_quota', 429, secondsToDayEnd(now));
      }
    }
    await tx.query(`
      UPDATE khutbah.ip_quota SET reserved_ms=reserved_ms+$3, provider_attempts=provider_attempts+$4
      WHERE ip_key=ANY($1::text[]) AND day=$2
    `, [keys, day, debit, Number(providerAttempt)]);
  }

  async create(dto: CreateSessionDto, hash: Buffer, ip: string) {
    const refKey = refQuotaKey(dto.refToken, this.config.quotaSecret);
    const [existing]: Session[] = await this.db.query('SELECT * FROM khutbah.sessions WHERE id=$1', [dto.sessionId]);
    if (existing) return this.matchesCreation(existing, dto, hash, refKey);
    const archive = this.config.adminArchiveEnabled;
    if (archive && dto.adminArchiveNoticeVersion !== ADMIN_ARCHIVE_NOTICE_VERSION) return fail('archive_notice_required', 409);
    if (dto.retainTranscript && !this.config.transcriptPersistence) return fail('transcript_retention_disabled', 400);
    try {
      await this.turnstile.verifyToken(dto.captchaToken, ip, {
        action: 'khutbah_start', hostname: this.config.turnstileHostname, idempotencyKey: dto.sessionId,
      });
    } catch (error) {
      if (error instanceof BadRequestException) return fail('captcha_failed', 400);
      return fail('captcha_unavailable', 503, 3);
    }

    const ipKey = ipQuotaKey(ip, this.config.quotaSecret);
    return this.db.transaction(async tx => {
      // A session ID may be retried after the guest switches networks.
      await tx.query('SELECT pg_advisory_xact_lock(731940, hashtext($1))', [dto.sessionId]);
      const [alreadyCreated]: Session[] = await tx.query('SELECT * FROM khutbah.sessions WHERE id=$1', [dto.sessionId]);
      if (alreadyCreated) return this.matchesCreation(alreadyCreated, dto, hash, refKey);
      const now = Date.now();
      const day = utcDay(now);
      const keys = [ipKey, refKey];
      let captureMs = this.config.maxSessionMinutes * 60_000;
      for (const key of keys) {
        const quota = await this.lockQuota(tx, key, day);
        captureMs = Math.min(captureMs, this.config.dailyMinuteLimit * 60_000 - quota.reserved_ms);
        if (quota.starts >= this.config.dailyStartLimit || quota.provider_attempts >= this.config.dailyAttemptLimit || captureMs <= 0) {
          return fail('daily_quota', 429, secondsToDayEnd(now));
        }
      }
      const [active]: { count: string }[] = await tx.query(
        "SELECT count(*) FROM khutbah.sessions WHERE ip_key=$1 AND state='active' AND expires_at>clock_timestamp()", [ipKey],
      );
      if (Number(active.count) >= this.config.maxActivePerIp) return fail('too_many_sessions', 429, 30);

      const captureUntil = new Date(now + captureMs);
      const expiresAt = new Date(captureUntil.getTime() + DRAIN_MS);
      const [session]: Session[] = await tx.query(`
        INSERT INTO khutbah.sessions (id, owner_hash, ip_key, ref_key, target_language, created_at, capture_until, expires_at,
          retain_transcript, client_ip, admin_archive_until)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::inet,$11) RETURNING *
      `, [dto.sessionId, hash, ipKey, refKey, dto.targetLanguage, new Date(now), captureUntil, expiresAt, !!dto.retainTranscript,
        archive ? canonicalIp(ip) : null, archive ? new Date(expiresAt.getTime() + TRANSCRIPT_RETENTION_MS) : null]);
      await tx.query('UPDATE khutbah.ip_quota SET starts=starts+1 WHERE ip_key=ANY($1::text[]) AND day=$2', [keys, day]);
      return this.matchesCreation(session, dto, hash, refKey);
    });
  }

  private assertActive(session: Session) {
    if (session.state !== 'active' || session.expires_at.getTime() <= Date.now()) return fail('session_closed', 410);
  }

  private async chunk(tx: EntityManager, sessionId: string, sequence: number): Promise<Chunk | undefined> {
    const [record]: Chunk[] = await tx.query('SELECT * FROM khutbah.chunks WHERE session_id=$1 AND sequence=$2', [sessionId, sequence]);
    return record;
  }

  private activeLease(chunk: Chunk | undefined): number {
    if (chunk?.state !== 'processing' || !chunk.lease_until) return 0;
    return Math.max(0, Math.ceil((chunk.lease_until.getTime() - Date.now()) / 1000));
  }

  private async claim(
    sessionId: string, hash: Buffer, dto: ChunkDto, digest: string, duration: number, currentIpKey: string,
  ): Promise<{ replay: ChunkResult } | { claim: Claim }> {
    return this.db.transaction(async tx => {
      // Serialize short admission transactions across instances without holding a DB connection during Gemini.
      await tx.query('SELECT pg_advisory_xact_lock(784590319)');
      const session = await this.owner(sessionId, hash, tx, true);
      this.assertActive(session);
      const stored = await this.chunk(tx, sessionId, dto.sequence);
      if (stored?.fingerprint !== undefined && stored.fingerprint !== digest) return fail('chunk_conflict', 409);
      if (stored?.result) return { replay: stored.result };
      if (stored?.state === 'failed') return fail(stored.terminal_error ?? 'chunk_failed', 422);
      const retry = this.activeLease(stored);
      if (retry) return fail('chunk_in_progress', 409, retry);
      if (dto.sequence !== session.next_sequence) return fail('unexpected_sequence', 409);
      const attempt = (stored?.attempt_count ?? 0) + 1;
      if (attempt > this.config.maxRetries + 1) return fail('attempts_exhausted', 422);

      const overlap = dto.overlapDurationMs;
      const continuous = session.last_was_audio && Math.abs(dto.startTimeMs + overlap - session.last_end_ms) <= 1;
      if (
        overlap > this.config.overlapDurationMs || overlap >= Math.round(duration) ||
        dto.endTimeMs > this.captureDurationMs(session) ||
        dto.endTimeMs > Date.now() - session.created_at.getTime() + 3_000 ||
        (overlap > 0 && !continuous) || dto.startTimeMs + overlap < session.last_end_ms - 1 ||
        dto.endTimeMs <= session.last_end_ms
      ) return fail('invalid_timeline', 400);

      const [active]: { count: string }[] = await tx.query(
        "SELECT count(*) FROM khutbah.chunks WHERE state='processing' AND lease_until>clock_timestamp()",
      );
      if (Number(active.count) >= this.config.globalConcurrency) return fail('translation_busy', 429, 2);
      const uniqueMs = Math.max(1, Math.round(duration) - overlap);
      const reservedUntil = Math.max(session.last_end_ms, session.quota_reserved_until_ms);
      const debit = stored ? 0 : Math.max(uniqueMs, dto.endTimeMs - reservedUntil);
      await this.chargeQuota(tx, session, currentIpKey, debit, true);

      const id = randomUUID();
      await tx.query(`
        INSERT INTO khutbah.chunks (session_id, sequence, state, fingerprint, attempt_count, lease_id, lease_until)
        VALUES ($1,$2,'processing',$3,$4,$5,$6)
        ON CONFLICT (session_id, sequence) DO UPDATE SET
          state='processing', attempt_count=EXCLUDED.attempt_count, lease_id=EXCLUDED.lease_id, lease_until=EXCLUDED.lease_until
      `, [sessionId, dto.sequence, digest, attempt, id, new Date(Date.now() + this.config.requestTimeoutMs + 10_000)]);
      await tx.query(`
        UPDATE khutbah.sessions SET provider_attempts=provider_attempts+1, usage_partial=usage_partial OR $2,
          quota_reserved_until_ms=GREATEST(quota_reserved_until_ms,$3) WHERE id=$1
      `, [sessionId, stored?.state === 'processing', dto.endTimeMs]);
      return { claim: { id, target: session.target_language, context: session.context ?? emptyContinuity, continuous, duration, attempt, reservedAudioMs: uniqueMs } };
    });
  }

  private async recordUsage(tx: EntityManager, sessionId: string, usage: Usage) {
    const cost = estimateKhutbahCost(usage, this.config.prices);
    await tx.query(`
      UPDATE khutbah.sessions SET
        known_input_tokens=known_input_tokens+$2, known_output_tokens=known_output_tokens+$3,
        known_thinking_tokens=known_thinking_tokens+$4, known_total_tokens=known_total_tokens+$5,
        known_audio_tokens=known_audio_tokens+$6, known_text_tokens=known_text_tokens+$7,
        known_cached_tokens=known_cached_tokens+$8, estimated_usd=estimated_usd+$9,
        usage_partial=usage_partial OR $10 WHERE id=$1
    `, [sessionId, usage.inputTokens ?? 0, usage.outputTokens ?? 0, usage.thinkingTokens ?? 0, usage.totalTokens ?? 0,
      usage.audioInputTokens ?? 0, usage.textInputTokens ?? 0, usage.cachedInputTokens ?? 0, cost ?? 0,
      cost === null || usage.totalTokens === null]);
  }

  async upload(sessionId: string, hash: Buffer, dto: ChunkDto, audio: Buffer, mime: string, uploadMs: number, ip: string, signal?: AbortSignal) {
    if (signal?.aborted) return fail('provider_interrupted', 499);
    const duration = mime === 'audio/wav' ? wavDurationMs(audio, this.config.maxWavBytes) : null;
    if (duration === null || duration > this.config.chunkDurationMs ||
        Math.abs(dto.endTimeMs - dto.startTimeMs - duration) > 1) return fail('invalid_wav', 400);
    const digest = fingerprint([dto.sequence, dto.startTimeMs, dto.endTimeMs, dto.overlapDurationMs], audio);
    const admission = await this.claim(sessionId, hash, dto, digest, duration, ipQuotaKey(ip, this.config.quotaSecret));
    if ('replay' in admission) return admission.replay;

    const claim = admission.claim;
    const started = performance.now();
    const logFields = {
      category: 'khutbah', sessionId, sequence: dto.sequence, durationMs: duration, bytes: audio.length,
      queueDelayMs: dto.queueDelayMs, retryCount: dto.retryCount, providerAttempt: claim.attempt, uploadMs,
    };
    let translated: Awaited<ReturnType<GeminiService['translateKhutbahAudio']>>;
    try {
      translated = await this.gemini.translateKhutbahAudio({
        audio, durationMs: duration, targetLanguage: claim.target, overlapDurationMs: dto.overlapDurationMs,
        config: this.config, context: geminiContext(claim.continuous ? claim.context : emptyContinuity),
        attempt: claim.attempt, cancellation: signal,
      });
    } catch (error) {
      const upstream = error instanceof KhutbahProviderError ? error : new KhutbahProviderError('provider_unavailable');
      const temporary = ['provider_unavailable', 'provider_timeout', 'provider_throttled',
        'provider_invalid_output', 'provider_truncated', 'provider_language_mismatch', 'provider_interrupted']
        .includes(upstream.code);
      const terminal = !temporary || claim.attempt >= this.config.maxRetries + 1;
      await this.db.transaction(async tx => {
        const session = await this.owner(sessionId, hash, tx, true);
        const row = await this.chunk(tx, sessionId, dto.sequence);
        if (row?.lease_id !== claim.id) return;
        await this.recordUsage(tx, sessionId, upstream.usage);
        await tx.query(`
          UPDATE khutbah.chunks SET state=$3, lease_id=NULL, lease_until=NULL, terminal_error=$4
          WHERE session_id=$1 AND sequence=$2
        `, [sessionId, dto.sequence, terminal ? 'failed' : 'retryable', terminal ? upstream.code : null]);
      });
      this.logger.warn({ ...logFields, errorCategory: upstream.code, modelVersion: upstream.modelVersion,
        geminiMs: Math.round(performance.now() - started), usage: upstream.usage });
      if (upstream.code === 'provider_interrupted') return fail(upstream.code, 499);
      if (upstream.code === 'provider_configuration') return fail(upstream.code, 422);
      if (terminal) return fail(upstream.code, 422);
      return fail(upstream.code, upstream.code === 'provider_throttled' ? 429 : upstream.code === 'provider_timeout' ? 504 : 503,
        upstream.retryAfter);
    }

    const geminiMs = Math.round(performance.now() - started);
    const { segments, context } = reconcileContinuity(claim.context, translated.result, dto, claim.continuous);
    const result: ChunkResult = {
      sessionId, sequence: dto.sequence, segments, usage: translated.usage, processingTimeMs: geminiMs,
    };
    const committed = await this.db.transaction(async tx => {
      const session = await this.owner(sessionId, hash, tx, true);
      const row = await this.chunk(tx, sessionId, dto.sequence);
      if (row?.lease_id !== claim.id) return false;
      await this.recordUsage(tx, sessionId, translated.usage);
      if (session.state !== 'active' || session.expires_at.getTime() <= Date.now()) {
        await tx.query(`
          UPDATE khutbah.chunks SET lease_id=NULL, lease_until=NULL, state='failed'
          WHERE session_id=$1 AND sequence=$2
        `, [sessionId, dto.sequence]);
        return false;
      }
      await tx.query(`
        UPDATE khutbah.chunks SET state='completed', result=$3, lease_id=NULL, lease_until=NULL
        WHERE session_id=$1 AND sequence=$2
      `, [sessionId, dto.sequence, JSON.stringify(result)]);
      await tx.query(`
        UPDATE khutbah.sessions SET next_sequence=$2, last_end_ms=$3, last_was_audio=true,
          context=$4, processed_audio_ms=processed_audio_ms+$5, processed_chunks=processed_chunks+1 WHERE id=$1
      `, [sessionId, dto.sequence + 1, dto.endTimeMs, JSON.stringify(context), claim.reservedAudioMs]);
      return true;
    });
    this.logger.log({ ...logFields, geminiMs, modelVersion: translated.version, containsSpeech: translated.result.containsSpeech,
      usage: translated.usage, estimatedUsd: estimateKhutbahCost(translated.usage, this.config.prices), committed });
    if (!committed) return fail('chunk_lease_lost', 409, 1);
    return result;
  }

  async gap(sessionId: string, hash: Buffer, dto: GapDto, ip: string): Promise<ChunkResult> {
    const digest = fingerprint([dto.firstSequence, dto.lastSequence, dto.startTimeMs, dto.endTimeMs, dto.reason]);
    const result = await this.db.transaction(async tx => {
      const session = await this.owner(sessionId, hash, tx, true);
      this.assertActive(session);
      const existing = await this.chunk(tx, sessionId, dto.firstSequence);
      if (existing?.result && existing.fingerprint === digest) return existing.result;
      if (existing?.state === 'completed' && existing.result && dto.reason === 'upload_failed' &&
          dto.firstSequence === dto.lastSequence) return existing.result;
      const retry = this.activeLease(existing);
      if (retry) return fail('chunk_in_progress', 409, retry);
      if (session.next_sequence !== dto.firstSequence) return fail('unexpected_sequence', 409);
      if (
        dto.lastSequence < dto.firstSequence || dto.endTimeMs <= dto.startTimeMs ||
        dto.startTimeMs < session.last_end_ms - 1 || dto.endTimeMs <= session.last_end_ms ||
        dto.endTimeMs > this.captureDurationMs(session) ||
        dto.endTimeMs > Date.now() - session.created_at.getTime() + 3_000
      ) return fail('invalid_timeline', 400);

      const reservedUntil = Math.max(session.last_end_ms, session.quota_reserved_until_ms);
      const debit = Math.max(0, dto.endTimeMs - reservedUntil);
      await this.chargeQuota(tx, session, ipQuotaKey(ip, this.config.quotaSecret), debit, false);
      const result = {
        sessionId, sequence: dto.firstSequence,
        segments: closeProvisional(session.context ?? emptyContinuity),
        gaps: [dto],
      };
      await tx.query(`
        INSERT INTO khutbah.chunks (session_id, sequence, state, fingerprint, result)
        VALUES ($1,$2,'gap',$3,$4)
        ON CONFLICT (session_id, sequence) DO UPDATE SET state='gap', fingerprint=EXCLUDED.fingerprint,
          result=EXCLUDED.result, lease_id=NULL, lease_until=NULL
      `, [sessionId, dto.firstSequence, digest, JSON.stringify(result)]);
      await tx.query(`
        UPDATE khutbah.sessions SET next_sequence=$2, last_end_ms=$3, last_was_audio=false, context=NULL,
          usage_partial=usage_partial OR $4, quota_reserved_until_ms=GREATEST(quota_reserved_until_ms,$3) WHERE id=$1
      `, [sessionId, dto.lastSequence + 1, dto.endTimeMs, existing?.state === 'processing']);
      return result;
    });
    this.logger.log({ category: 'khutbah', sessionId, sequence: dto.firstSequence, gapReason: dto.reason,
      durationMs: dto.endTimeMs - dto.startTimeMs });
    return result;
  }

  async status(sessionId: string, hash: Buffer, afterSequence?: number) {
    const session = await this.owner(sessionId, hash);
    if (afterSequence === undefined) return this.sessionView(session);
    if (!session.retain_transcript || !this.config.transcriptPersistence ||
        (session.retained_until ?? session.expires_at).getTime() <= Date.now()) return fail('transcript_unavailable', 404);
    const rows: { sequence: number; result: ChunkResult }[] = await this.db.query(`
      SELECT sequence, result FROM khutbah.chunks WHERE session_id=$1 AND sequence>$2 AND result IS NOT NULL
      ORDER BY sequence LIMIT 25
    `, [sessionId, afterSequence]);
    return { ...this.sessionView(session), transcript: rows.map(row => row.result),
      afterSequence: rows.length === 25 ? rows[24].sequence : null };
  }

  async end(sessionId: string, hash: Buffer, mode: 'drain' | 'cancel') {
    return this.db.transaction(async tx => {
      const session = await this.owner(sessionId, hash, tx, true);
      if (session.state !== 'active') return this.sessionView(session);
      const now = Date.now();
      const expired = session.expires_at.getTime() <= now;
      const pending = await this.chunk(tx, sessionId, session.next_sequence);
      const retry = this.activeLease(pending);
      if (retry && mode === 'drain' && !expired) return fail('chunk_in_progress', 409, retry);
      const archiveUntil = session.admin_archive_until
        ? new Date((expired ? session.expires_at.getTime() : now) + TRANSCRIPT_RETENTION_MS) : null;
      await tx.query(`
        UPDATE khutbah.sessions SET state=$2, ended_at=$3, retained_until=$4, context=NULL,
          unresolved_id=$5, usage_partial=usage_partial OR $6, admin_archive_until=$7 WHERE id=$1
      `, [sessionId, expired ? 'expired' : mode === 'cancel' ? 'cancelled' : 'completed', new Date(now),
        session.retain_transcript ? new Date(now + TRANSCRIPT_RETENTION_MS) : null,
        session.context?.provisional?.id ?? null, pending?.state === 'processing', archiveUntil]);
      if (!session.retain_transcript && (!archiveUntil || archiveUntil.getTime() <= now)) {
        await tx.query('UPDATE khutbah.chunks SET result=NULL WHERE session_id=$1 AND result IS NOT NULL', [sessionId]);
      }
      return this.sessionView(await this.owner(sessionId, hash, tx));
    });
  }
}

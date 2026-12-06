import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { canonicalIp } from './khutbah-access';
import type { ChunkResult } from './khutbah.types';

export const ADMIN_KHUTBAH_STATUSES = ['active', 'completed', 'cancelled', 'expired'] as const;
export type AdminKhutbahStatus = typeof ADMIN_KHUTBAH_STATUSES[number];
export const ADMIN_KHUTBAH_REF_PREFIX = 'khb_';
const PAGE_SIZE = 25;

interface SessionRow {
  id: string;
  ref_key: string | null;
  ip_address: string | null;
  target_language: string;
  status: AdminKhutbahStatus;
  created_at: Date;
  ended_at: Date | null;
  cursor_at: string;
  last_end_ms: number;
  admin_archive_until: Date | null;
  transcript_status: 'available' | 'expired' | 'not_archived';
}

interface SearchFilters {
  ipAddress?: string;
  khutbaRefId?: string;
  sessionId?: string;
  status?: AdminKhutbahStatus;
  cursor?: string;
}

const effectiveStatus = `CASE WHEN s.state = 'active' AND s.expires_at <= statement_timestamp()
  THEN 'expired' ELSE s.state END`;
const sessionColumns = `s.id, s.ref_key, host(s.client_ip) AS ip_address, s.target_language,
  ${effectiveStatus} AS status, s.created_at,
  CASE WHEN (${effectiveStatus}) = 'expired' THEN s.expires_at ELSE s.ended_at END AS ended_at,
  to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,
  s.last_end_ms, s.admin_archive_until,
  CASE WHEN s.admin_archive_until IS NULL THEN 'not_archived'
       WHEN s.admin_archive_until <= statement_timestamp() THEN 'expired'
       ELSE 'available' END AS transcript_status`;

const cursorPattern = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;

function decodeCursor(cursor: string | undefined) {
  if (!cursor) return null;
  const match = cursorPattern.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  const date = match ? new Date(match[1]) : null;
  if (!match || !date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== match[1].slice(0, 19)) {
    throw new BadRequestException('Invalid session cursor.');
  }
  return { timestamp: match[1], id: match[2] };
}

function sessionView(row: SessionRow) {
  return {
    sessionId: row.id,
    khutbaRefId: row.ref_key ? ADMIN_KHUTBAH_REF_PREFIX + row.ref_key.slice('ref:'.length) : null,
    ipAddress: row.ip_address,
    targetLanguage: row.target_language,
    startedAt: row.created_at.toISOString(),
    endedAt: row.ended_at?.toISOString() ?? null,
    status: row.status,
    recordedDurationMs: row.last_end_ms,
    transcriptStatus: row.transcript_status,
    transcriptExpiresAt: row.admin_archive_until?.toISOString() ?? null,
  };
}

@Injectable()
export class KhutbahAdminService {
  constructor(private readonly db: DataSource) {}

  async search(filters: SearchFilters) {
    const cursor = decodeCursor(filters.cursor);
    const refKey = filters.khutbaRefId ? 'ref:' + filters.khutbaRefId.slice(ADMIN_KHUTBAH_REF_PREFIX.length).toLowerCase() : null;
    const rows: SessionRow[] = await this.db.query(`
      SELECT ${sessionColumns} FROM khutbah.sessions s
      WHERE s.created_at >= statement_timestamp() - interval '30 days'
        AND ($1::inet IS NULL OR s.client_ip = $1::inet)
        AND ($2::text IS NULL OR s.ref_key = $2::text)
        AND ($3::uuid IS NULL OR s.id = $3::uuid)
        AND ($4::text IS NULL OR (${effectiveStatus}) = $4::text)
        AND ($5::timestamptz IS NULL OR (s.created_at, s.id) < ($5::timestamptz, $6::uuid))
      ORDER BY s.created_at DESC, s.id DESC LIMIT $7
    `, [filters.ipAddress ? canonicalIp(filters.ipAddress) : null, refKey, filters.sessionId ?? null,
      filters.status ?? null, cursor?.timestamp ?? null, cursor?.id ?? null, PAGE_SIZE + 1]);
    const items = rows.slice(0, PAGE_SIZE);
    const last = items.at(-1);
    return {
      items: items.map(sessionView),
      nextCursor: last && rows.length > PAGE_SIZE ? Buffer.from(`${last.cursor_at}|${last.id}`).toString('base64url') : null,
    };
  }

  async transcript(sessionId: string, afterSequence: number) {
    const [row]: (SessionRow & { chunks: { sequence: number; result: ChunkResult }[] })[] = await this.db.query(`
      SELECT ${sessionColumns}, COALESCE((
        SELECT jsonb_agg(chunk ORDER BY chunk.sequence) FROM (
          SELECT c.sequence, c.result FROM khutbah.chunks c
          WHERE c.session_id = s.id AND c.sequence > $2 AND c.result IS NOT NULL
            AND s.admin_archive_until > statement_timestamp()
          ORDER BY c.sequence LIMIT $3
        ) chunk
      ), '[]'::jsonb) AS chunks
      FROM khutbah.sessions s WHERE s.id = $1 AND s.created_at >= statement_timestamp() - interval '30 days'
    `, [sessionId, afterSequence, PAGE_SIZE + 1]);
    if (!row) throw new NotFoundException('session_not_found');
    if (row.transcript_status !== 'available') throw new NotFoundException('transcript_unavailable');
    const chunks = row.chunks.slice(0, PAGE_SIZE);
    return {
      session: sessionView(row),
      transcript: chunks.map(({ result: { sessionId, sequence, segments, gaps } }) => ({ sessionId, sequence, segments, gaps })),
      afterSequence: row.chunks.length > PAGE_SIZE ? chunks[chunks.length - 1].sequence : null,
    };
  }
}

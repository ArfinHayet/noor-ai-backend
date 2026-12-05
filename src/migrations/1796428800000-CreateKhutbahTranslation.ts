import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateKhutbahTranslation1796428800000 implements MigrationInterface {
  async up(db: QueryRunner): Promise<void> {
    await db.query(`
      CREATE SCHEMA khutbah;
      REVOKE ALL ON SCHEMA khutbah FROM PUBLIC;
      CREATE TABLE khutbah.sessions (
        id uuid PRIMARY KEY, owner_hash bytea NOT NULL,
        ip_key text NOT NULL, target_language text NOT NULL CHECK (target_language IN ('bn','en','ur')),
        state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','completed','cancelled','expired')),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        capture_until timestamptz NOT NULL, expires_at timestamptz NOT NULL,
        ended_at timestamptz, retained_until timestamptz, retain_transcript boolean NOT NULL DEFAULT false,
        next_sequence integer NOT NULL DEFAULT 1, last_end_ms integer NOT NULL DEFAULT 0,
        last_was_audio boolean NOT NULL DEFAULT false, context jsonb,
        unresolved_id uuid, processed_audio_ms integer NOT NULL DEFAULT 0,
        processed_chunks integer NOT NULL DEFAULT 0, provider_attempts integer NOT NULL DEFAULT 0,
        known_input_tokens bigint NOT NULL DEFAULT 0, known_output_tokens bigint NOT NULL DEFAULT 0,
        known_thinking_tokens bigint NOT NULL DEFAULT 0, known_total_tokens bigint NOT NULL DEFAULT 0,
        known_audio_tokens bigint NOT NULL DEFAULT 0, known_text_tokens bigint NOT NULL DEFAULT 0,
        known_cached_tokens bigint NOT NULL DEFAULT 0, estimated_usd numeric(16,8) NOT NULL DEFAULT 0,
        usage_partial boolean NOT NULL DEFAULT false
      );
      CREATE INDEX khutbah_session_expiry_idx ON khutbah.sessions (expires_at);
      CREATE INDEX khutbah_session_ip_idx ON khutbah.sessions (ip_key, expires_at) WHERE state = 'active';
      CREATE TABLE khutbah.ip_quota (
        ip_key text NOT NULL, day date NOT NULL, reserved_ms integer NOT NULL DEFAULT 0,
        starts integer NOT NULL DEFAULT 0, provider_attempts integer NOT NULL DEFAULT 0,
        PRIMARY KEY (ip_key, day)
      );
      CREATE TABLE khutbah.chunks (
        session_id uuid NOT NULL REFERENCES khutbah.sessions(id) ON DELETE CASCADE,
        sequence integer NOT NULL CHECK (sequence BETWEEN 1 AND 1024),
        state text NOT NULL CHECK (state IN ('processing','retryable','failed','completed','gap')),
        fingerprint text NOT NULL,
        attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 4),
        lease_id uuid, lease_until timestamptz,
        result jsonb, terminal_error text,
        PRIMARY KEY (session_id, sequence)
      );
      CREATE INDEX khutbah_chunk_lease_idx ON khutbah.chunks (lease_until) WHERE state = 'processing';
      CREATE FUNCTION khutbah.purge() RETURNS void
      LANGUAGE sql SET search_path = pg_catalog, khutbah AS $purge$
        UPDATE khutbah.sessions SET
          state = 'expired', ended_at = clock_timestamp(), unresolved_id = (context->'provisional'->>'id')::uuid,
          context = NULL, retained_until = CASE WHEN retain_transcript THEN expires_at + interval '24 hours' END
        WHERE state = 'active' AND expires_at <= clock_timestamp();
        UPDATE khutbah.chunks c SET result = NULL
        FROM khutbah.sessions s WHERE c.session_id = s.id AND s.state <> 'active'
          AND (s.retained_until IS NULL OR s.retained_until <= clock_timestamp()) AND c.result IS NOT NULL;
        DELETE FROM khutbah.sessions WHERE created_at < clock_timestamp() - interval '30 days';
        DELETE FROM khutbah.ip_quota WHERE day < (clock_timestamp() AT TIME ZONE 'UTC')::date - 1;
      $purge$;
      REVOKE ALL ON FUNCTION khutbah.purge() FROM PUBLIC;
      DO $cron$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
          PERFORM cron.schedule('noorai-khutbah-purge', '*/5 * * * *', 'SELECT khutbah.purge()');
        END IF;
      END
      $cron$;
    `);
  }

  async down(db: QueryRunner): Promise<void> {
    await db.query(`
      DO $cron$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
          PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'noorai-khutbah-purge';
        END IF;
      END
      $cron$;
      DROP FUNCTION khutbah.purge();
      DROP TABLE khutbah.chunks, khutbah.ip_quota, khutbah.sessions;
      DROP SCHEMA khutbah;
    `);
  }
}

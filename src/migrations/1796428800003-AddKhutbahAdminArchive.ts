import { MigrationInterface, QueryRunner } from 'typeorm';

function purgeFunction(retainAdminArchive: boolean) {
  return `
    CREATE OR REPLACE FUNCTION khutbah.purge() RETURNS void
    LANGUAGE sql SET search_path = pg_catalog, khutbah AS $purge$
      UPDATE khutbah.sessions SET
        state = 'expired', ended_at = clock_timestamp(), unresolved_id = (context->'provisional'->>'id')::uuid,
        context = NULL, retained_until = CASE WHEN retain_transcript THEN expires_at + interval '24 hours' END
      WHERE state = 'active' AND expires_at <= clock_timestamp();
      UPDATE khutbah.chunks c SET result = NULL
      FROM khutbah.sessions s WHERE c.session_id = s.id AND s.state <> 'active'
        AND (s.retained_until IS NULL OR s.retained_until <= clock_timestamp())
        ${retainAdminArchive ? 'AND (s.admin_archive_until IS NULL OR s.admin_archive_until <= clock_timestamp())' : ''}
        AND c.result IS NOT NULL;
      DELETE FROM khutbah.sessions WHERE created_at < clock_timestamp() - interval '30 days';
      DELETE FROM khutbah.ip_quota WHERE day < (clock_timestamp() AT TIME ZONE 'UTC')::date - 1;
    $purge$;
  `;
}

export class AddKhutbahAdminArchive1796428800003 implements MigrationInterface {
  async up(db: QueryRunner): Promise<void> {
    await db.query(`
      ALTER TABLE khutbah.sessions ADD COLUMN client_ip inet, ADD COLUMN admin_archive_until timestamptz;
      CREATE INDEX khutbah_admin_ip_idx ON khutbah.sessions (client_ip, created_at DESC, id DESC) WHERE client_ip IS NOT NULL;
      CREATE INDEX khutbah_admin_ref_idx ON khutbah.sessions (ref_key, created_at DESC, id DESC) WHERE ref_key IS NOT NULL;
      CREATE INDEX khutbah_admin_created_idx ON khutbah.sessions (created_at DESC, id DESC);
      ${purgeFunction(true)}
    `);
  }

  async down(db: QueryRunner): Promise<void> {
    await db.query(`
      ${purgeFunction(false)}
      DROP INDEX khutbah.khutbah_admin_created_idx, khutbah.khutbah_admin_ref_idx, khutbah.khutbah_admin_ip_idx;
      ALTER TABLE khutbah.sessions DROP COLUMN client_ip, DROP COLUMN admin_archive_until;
    `);
  }
}

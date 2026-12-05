import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddKhutbahBrowserQuota1796428800002 implements MigrationInterface {
  async up(db: QueryRunner): Promise<void> {
    await db.query(`
      ALTER TABLE khutbah.sessions
        ADD COLUMN ref_key text,
        ADD COLUMN quota_reserved_until_ms integer NOT NULL DEFAULT 0;
      UPDATE khutbah.sessions SET quota_reserved_until_ms = last_end_ms WHERE last_end_ms > 0;
    `);
  }

  async down(db: QueryRunner): Promise<void> {
    await db.query(`
      DELETE FROM khutbah.ip_quota WHERE ip_key LIKE 'ref:%';
      ALTER TABLE khutbah.sessions DROP COLUMN ref_key, DROP COLUMN quota_reserved_until_ms;
    `);
  }
}

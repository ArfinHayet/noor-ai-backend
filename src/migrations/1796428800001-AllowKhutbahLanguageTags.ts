import { MigrationInterface, QueryRunner } from 'typeorm';

export class AllowKhutbahLanguageTags1796428800001 implements MigrationInterface {
  async up(db: QueryRunner): Promise<void> {
    await db.query(`
      ALTER TABLE khutbah.sessions
        DROP CONSTRAINT sessions_target_language_check,
        ADD CONSTRAINT sessions_target_language_format_check CHECK (
          char_length(target_language) BETWEEN 2 AND 35
          AND target_language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$'
        )
    `);
  }

  async down(db: QueryRunner): Promise<void> {
    await db.query(`
      ALTER TABLE khutbah.sessions
        DROP CONSTRAINT sessions_target_language_format_check,
        ADD CONSTRAINT sessions_target_language_check CHECK (target_language IN ('bn', 'en', 'ur'))
    `);
  }
}

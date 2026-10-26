import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { BadRequestException, ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { Client } from 'pg';
import { Repository } from 'typeorm';
import { ChatController } from '../chat/chat.controller';
import { MessageLogEntity } from '../chat/entities/message-log.entity';
import { MessageLogService } from '../chat/services/message-log.service';
import { SupabaseAdminGuard } from '../common/guards/supabase-admin.guard';

async function main(): Promise<void> {
  let capturedSql = '';
  let capturedParameters: unknown[] = [];
  let rows: Array<{ date: string; count: string }> = [
    { date: '2026-01-01', count: '0' },
    { date: '2026-01-02', count: '3' },
  ];
  const service = new MessageLogService({
    query: async (sql: string, parameters: unknown[]) => {
      capturedSql = sql;
      capturedParameters = parameters;
      return rows;
    },
  } as unknown as Repository<MessageLogEntity>);

  const stats = await service.getQuestionStats(7);
  assert.deepEqual(capturedParameters, [7, 'Asia/Dhaka']);
  assert.deepEqual(stats, {
    days: 7,
    timeZone: 'Asia/Dhaka',
    totalQuestions: 3,
    series: [
      { date: '2026-01-01', count: 0 },
      { date: '2026-01-02', count: 3 },
    ],
  });
  rows = [{ date: '2026-01-02', count: '0' }];
  assert.equal((await service.getQuestionStats(7)).totalQuestions, 0);
  console.log('PASS numeric counts, totals, and timezone parameters');

  // Invoke only this route without constructing unrelated chat dependencies.
  const controller = Object.create(ChatController.prototype) as ChatController;
  Object.assign(controller, { messageLogService: service });

  assert.equal((await controller.getQuestionStats()).days, 7);
  for (const days of [7, 15, 30, 90]) {
    assert.equal((await controller.getQuestionStats(String(days))).days, days);
    assert.deepEqual(capturedParameters, [days, 'Asia/Dhaka']);
  }
  for (const invalid of ['', '0', '-7', '8', '365', '7.0', '7x', ' 7', '7,15']) {
    await assert.rejects(controller.getQuestionStats(invalid), BadRequestException);
  }
  await assert.rejects(
    controller.getQuestionStats(['7', '15'] as unknown as string),
    BadRequestException,
  );
  assert.equal(
    Reflect.getMetadata(PATH_METADATA, ChatController.prototype.getQuestionStats),
    'admin/question-stats',
  );
  assert.ok(
    Reflect.getMetadata(GUARDS_METADATA, ChatController.prototype.getQuestionStats)
      .includes(SupabaseAdminGuard),
  );
  console.log('PASS default range, allowed ranges, invalid inputs, and admin guard');

  const guard = new SupabaseAdminGuard(new ConfigService({
    supabase: {
      url: 'https://supabase.invalid',
      anonKey: 'fixture-key',
      adminEmails: ['admin@example.com'],
    },
  }));
  function authContext(authorization?: string): ExecutionContext {
    return {
      switchToHttp: () => ({ getRequest: () => ({ headers: { authorization } }) }),
    } as unknown as ExecutionContext;
  }
  await assert.rejects(guard.canActivate(authContext()), UnauthorizedException);
  const originalGet = axios.get;
  try {
    axios.get = (async () => ({ data: { email: 'user@example.com' } })) as typeof axios.get;
    await assert.rejects(guard.canActivate(authContext('Bearer fixture-token')), ForbiddenException);
    axios.get = (async () => { throw new Error('Token expired'); }) as typeof axios.get;
    await assert.rejects(guard.canActivate(authContext('Bearer fixture-token')), UnauthorizedException);
    axios.get = (async () => ({ data: { email: 'admin@example.com' } })) as typeof axios.get;
    assert.equal(await guard.canActivate(authContext('Bearer fixture-token')), true);
  } finally {
    axios.get = originalGet;
  }
  console.log('PASS missing/invalid tokens, unauthorized accounts, and allowed admins');

  const unavailableService = new MessageLogService({
    query: async () => { throw new Error('Database unavailable'); },
  } as unknown as Repository<MessageLogEntity>);
  await assert.rejects(unavailableService.getQuestionStats(7), /Database unavailable/);
  console.log('PASS database errors propagate instead of returning empty statistics');

  // An explicit test database URL enables real SQL checks. Fixtures shadow the
  // real table in a CTE; no application tables are read or written.
  const connectionString = process.env.QUESTION_STATS_TEST_DATABASE_URL;
  if (!connectionString) {
    console.log('SKIP SQL integration: set QUESTION_STATS_TEST_DATABASE_URL to enable');
    return;
  }

  const client = new Client({ connectionString, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    const fixtureSql = capturedSql.replace('WITH bounds AS', `
      WITH message_logs AS (
        SELECT * FROM jsonb_to_recordset($4::jsonb)
          AS fixture("createdAt" timestamptz, source text, "failureReason" text)
      ), bounds AS
    `).replaceAll('CURRENT_TIMESTAMP', '$3::timestamptz');
    const now = '2026-01-01T19:00:00Z'; // January 2 in Dhaka.
    const fixtures = [
      { createdAt: '2025-12-31T17:59:59Z', source: 'model' },
      { createdAt: '2025-12-31T18:00:00Z', source: 'model' },
      { createdAt: '2026-01-01T17:59:59Z', source: 'cache', failureReason: 'failed' },
      { createdAt: '2026-01-01T18:00:00Z', source: 'model' },
      { createdAt: '2026-01-01T18:01:00Z', source: 'summary' },
      { createdAt: '2026-01-02T18:00:00Z', source: 'model' },
      { createdAt: '2025-01-01T00:00:00Z', source: 'model' },
    ];

    for (const days of [7, 15, 30, 90]) {
      const start = new Date('2026-01-01T18:00:00Z');
      start.setUTCDate(start.getUTCDate() - days + 1);
      const boundaryFixtures = [
        ...fixtures,
        { createdAt: start.toISOString(), source: 'model' },
        { createdAt: new Date(start.getTime() - 1).toISOString(), source: 'model' },
      ];
      for (const input of [[], boundaryFixtures]) {
        const result = await client.query(fixtureSql, [
          days, 'Asia/Dhaka', now, JSON.stringify(input),
        ]);
        const dates = result.rows.map((row: { date: string }) => row.date);
        const expectedDates = Array.from({ length: days }, (_, index) => {
          const date = new Date('2026-01-02T00:00:00Z');
          date.setUTCDate(date.getUTCDate() - days + 1 + index);
          return date.toISOString().slice(0, 10);
        });
        assert.deepEqual(dates, expectedDates);
        for (const row of result.rows) {
          const expected = input.length === 0 ? 0 :
            row.date === expectedDates[0] ? 1 :
            row.date === '2025-12-31' ? 1 :
            row.date === '2026-01-01' ? 2 :
            row.date === '2026-01-02' ? 1 : 0;
          assert.equal(Number(row.count), expected, `${days} days: ${row.date}`);
        }
      }
    }
    console.log('PASS SQL: all ranges, empty/sparse data, Dhaka midnight/year boundaries, summaries, and failed chats');
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

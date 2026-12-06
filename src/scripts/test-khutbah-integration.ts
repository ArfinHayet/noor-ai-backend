import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BadRequestException, Module, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { MulterModule } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { DataSource } from 'typeorm';
import { ResponseInterceptor } from '../common/interceptors/response.interceptor';
import { HttpExceptionFilter } from '../common/filters/http-exception.filter';
import { SupabaseAdminGuard } from '../common/guards/supabase-admin.guard';
import { TurnstileService } from '../common/services/turnstile.service';
import { GeminiService } from '../gemini/gemini.service';
import { ipQuotaKey, refQuotaKey } from '../khutbah/khutbah-access';
import { KhutbahAdminController, khutbahAdminNoStore } from '../khutbah/khutbah-admin.controller';
import { KhutbahAdminService } from '../khutbah/khutbah-admin.service';
import { loadKhutbahConfig } from '../khutbah/khutbah.config';
import { KhutbahController, KhutbahEnabledGuard, KhutbahOwnerGuard } from '../khutbah/khutbah.controller';
import { KhutbahProviderError, readKhutbahUsage } from '../khutbah/khutbah-gemini';
import { KhutbahService } from '../khutbah/khutbah.service';
import type { TargetLanguage } from '../khutbah/khutbah.types';
import { CreateKhutbahTranslation1796428800000 } from '../migrations/1796428800000-CreateKhutbahTranslation';
import { AllowKhutbahLanguageTags1796428800001 } from '../migrations/1796428800001-AllowKhutbahLanguageTags';
import { AddKhutbahBrowserQuota1796428800002 } from '../migrations/1796428800002-AddKhutbahBrowserQuota';
import { AddKhutbahAdminArchive1796428800003 } from '../migrations/1796428800003-AddKhutbahAdminArchive';

const url = process.env.KHUTBAH_TEST_DATABASE_URL;
if (!url) throw new Error('Set KHUTBAH_TEST_DATABASE_URL to an empty local database named khutbah_test.');
const address = new URL(url);
if (!['localhost', '127.0.0.1', '[::1]'].includes(address.hostname) || address.pathname !== '/khutbah_test') {
  throw new Error('Integration tests require a dedicated loopback database named khutbah_test.');
}
const db = new DataSource({
  type: 'postgres', url,
  migrations: [CreateKhutbahTranslation1796428800000, AllowKhutbahLanguageTags1796428800001,
    AddKhutbahBrowserQuota1796428800002, AddKhutbahAdminArchive1796428800003],
});
const browserFixture = process.argv.includes('--serve');
const config = { ...loadKhutbahConfig(), enabled: true, quotaSecret: 'integration-test-secret-no-external-service',
  turnstileHostname: 'localhost', transcriptPersistence: true, adminArchiveEnabled: browserFixture, requestTimeoutMs: 500,
  ...(browserFixture ? { chunkDurationMs: 2000, overlapDurationMs: 500, silenceDetection: false } : {}),
};
const supabase = { url: '', anonKey: 'fixture-public-key', adminEmails: ['admin@example.test'] };
let calls = 0;
let providerMode = 'normal';
let unblock: () => void;
let entered: () => void;

@Module({
  imports: [MulterModule.register({ limits: { fileSize: config.maxWavBytes + 1, files: 1, fields: 6, fieldSize: 32, parts: 8 } })],
  controllers: [KhutbahController, KhutbahAdminController],
  providers: [
    KhutbahService, KhutbahEnabledGuard, KhutbahOwnerGuard, KhutbahAdminService, SupabaseAdminGuard,
    { provide: ConfigService, useValue: new ConfigService({ khutbah: config, supabase }) },
    { provide: DataSource, useValue: db },
    { provide: TurnstileService, useValue: { verifyToken: async (token: string, _ip: string, expected: { action: string }) => {
      assert.equal(expected.action, 'khutbah_start');
      if (token !== 'fixture') throw new BadRequestException('captcha_failed');
    } } },
    { provide: GeminiService, useValue: { translateKhutbahAudio: async (input: {
      durationMs: number; targetLanguage: TargetLanguage; cancellation?: AbortSignal;
    }) => {
      calls++;
      if (providerMode === 'blocked') throw new KhutbahProviderError('provider_blocked');
      if (providerMode === 'rate') throw new KhutbahProviderError('provider_throttled', undefined, undefined, 2);
      if (providerMode === 'wrong_language') throw new KhutbahProviderError('provider_language_mismatch');
      if (providerMode === 'holding') {
        await new Promise<void>(resolve => { unblock = resolve; entered(); });
      }
      if (providerMode === 'interruptible') {
        entered();
        try {
          await delay(5_000, undefined, { signal: input.cancellation });
          throw new Error('Expected the provider signal to abort');
        } catch (error) {
          if (!input.cancellation?.aborted) throw error;
          throw new KhutbahProviderError('provider_interrupted');
        }
      }
      if (browserFixture) {
        const incomplete = calls === 1;
        return {
          result: { containsSpeech: true, unfinishedArabic: incomplete ? 'إن الله مع' : '', segments: [{
            arabic: incomplete ? 'إن الله مع' : 'إن الله مع الصابرين',
            translation: incomplete ? 'اللہ ساتھ ہے' : 'بے شک اللہ صبر کرنے والوں کے ساتھ ہے۔',
            startOffsetMs: Math.min(200, Math.max(0, Math.floor(input.durationMs) - 1)),
            endOffsetMs: Math.min(700, Math.ceil(input.durationMs)),
            isUnclear: false, isIncomplete: incomplete, isOverlapCandidate: false, completesPrevious: calls === 2,
          }] },
          usage: readKhutbahUsage({ promptTokenCount: 60, candidatesTokenCount: 12, thoughtsTokenCount: 0, totalTokenCount: 72 }),
        };
      }
      return {
        result: { containsSpeech: true, unfinishedArabic: '', segments: [{
          arabic: 'إن الله مع الصابرين',
          translation: input.targetLanguage === 'bn'
            ? 'নিশ্চয়ই আল্লাহ ধৈর্যশীলদের সঙ্গে আছেন।' : 'God is with those who are patient.',
          startOffsetMs: 0, endOffsetMs: 700, isUnclear: false, isIncomplete: false,
          isOverlapCandidate: false, completesPrevious: false,
        }] },
        usage: readKhutbahUsage({ promptTokenCount: 60, candidatesTokenCount: 12, thoughtsTokenCount: 0, totalTokenCount: 72 }),
        version: 'gemini-3.5-flash-lite',
      };
    } } },
  ],
})
class FixtureModule {}

function createFixture(retainTranscript = false, captchaToken = 'fixture', targetLanguage = 'en', refToken = randomBytes(32).toString('base64url')) {
  return {
    token: randomBytes(32).toString('base64url'),
    body: { sessionId: randomUUID(), sourceLanguage: 'ar', targetLanguage, retainTranscript, captchaToken, refToken },
  };
}

function form(sequence: number, start: number, malformed = false) {
  const audio = Buffer.alloc(32_044);
  audio.write(malformed ? 'JUNK' : 'RIFF');
  audio.writeUInt32LE(32_036, 4);
  audio.write('WAVEfmt ', 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(16_000, 24);
  audio.writeUInt32LE(32_000, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write('data', 36);
  audio.writeUInt32LE(32_000, 40);
  const body = new FormData();
  body.set('audio', new Blob([new Uint8Array(audio)], { type: 'audio/wav' }), 'chunk.wav');
  body.set('sequence', String(sequence));
  body.set('startTimeMs', String(start));
  body.set('endTimeMs', String(start + 1000));
  body.set('overlapDurationMs', '0');
  return body;
}

async function main() {
  await db.initialize();
  const [existing] = await db.query("SELECT to_regnamespace('khutbah') AS schema");
  if (existing.schema) throw new Error('The isolated test database must be empty.');
  await db.runMigrations();
  const app = await NestFactory.create(FixtureModule, { logger: false });
  try {
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalInterceptors(new ResponseInterceptor());
    app.use('/api/v1/admin/khutbah', khutbahAdminNoStore);
    app.getHttpAdapter().getInstance().get('/auth/v1/user', (req: Request, res: Response) => {
      assert.equal(req.headers.apikey, supabase.anonKey);
      if (req.headers.authorization === 'Bearer fixture-admin') return res.json({ email: 'admin@example.test' });
      if (req.headers.authorization === 'Bearer fixture-member') return res.json({ email: 'member@example.test' });
      return res.status(401).end();
    });
    if (browserFixture) app.enableCors({ origin: 'http://127.0.0.1:3147', exposedHeaders: ['Retry-After'] });
    await app.listen(browserFixture ? 3148 : 0, '127.0.0.1');
    supabase.url = await app.getUrl();
    if (browserFixture) {
      console.log('Khutbah browser fixture ready at http://127.0.0.1:3148');
      await new Promise<void>(resolve => {
        process.once('SIGINT', resolve);
        process.once('SIGTERM', resolve);
      });
      return;
    }
    // Exercise the production trusted-ingress IP path with a fresh, private test server.
    process.env.VERCEL = '1';
    const base = await app.getUrl() + '/api/v1/khutbah';
    function request(route: string, token: string, body?: FormData | object, signal?: AbortSignal, ip = '198.51.100.1') {
      const headers = new Headers({ Authorization: 'Bearer ' + token, 'x-vercel-forwarded-for': ip });
      if (body && !(body instanceof FormData)) headers.set('Content-Type', 'application/json');
      return fetch(base + route, {
        headers, method: body ? 'POST' : 'GET', signal,
        body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
      });
    }

    const invalid = createFixture(false, 'invalid');
    assert.equal((await request('/sessions', invalid.token, invalid.body)).status, 400);
    const unsupported = createFixture(false, 'fixture', 'hi');
    assert.equal((await request('/sessions', unsupported.token, unsupported.body)).status, 400);
    const publicConfig = await fetch(base + '/config');
    const configBody = (await publicConfig.json()).data;
    assert.equal(configBody.adminArchiveNoticeVersion, null);
    assert.deepEqual(configBody.targetLanguageCodes, ['bn', 'en', 'ur']);
    assert.equal(configBody.maxSessionMinutes, 30);
    assert.equal(config.dailyMinuteLimit, 30);
    const missingRef = createFixture();
    const { refToken: _missing, ...withoutRef } = missingRef.body;
    assert.equal((await request('/sessions', missingRef.token, withoutRef)).status, 400);
    const fixture = createFixture(true);
    const { token, body } = fixture;
    const session = '/sessions/' + body.sessionId;
    assert.equal((await request('/sessions', token, body)).status, 201);
    assert.equal((await request('/sessions', token, body)).status, 201);
    assert.equal((await request(session + '/chunks', randomBytes(32).toString('base64url'), form(1, 0))).status, 404);
    assert.equal((await request(session + '/chunks', token, form(2, 1000))).status, 409);
    assert.equal((await request(session + '/chunks', token, form(1, 0, true))).status, 400);

    providerMode = 'holding';
    const enteredProvider = new Promise<void>(resolve => { entered = resolve; });
    const pending = request(session + '/chunks', token, form(1, 0));
    await enteredProvider;
    const duplicateWhileProcessing = await request(session + '/chunks', token, form(1, 0));
    assert.equal(duplicateWhileProcessing.status, 409);
    assert.ok(Number(duplicateWhileProcessing.headers.get('retry-after')) > 0);
    assert.equal(calls, 1);
    unblock();
    const first = await pending;
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    assert.equal(firstBody.data.segments[0].translation, 'God is with those who are patient.');
    const replay = await request(session + '/chunks', token, form(1, 0));
    assert.deepEqual((await replay.json()).data, firstBody.data);
    assert.equal((await request(session + '/chunks', token, form(1, 1))).status, 409);
    const recovered = await request(session + '/gaps', token,
      { firstSequence: 1, lastSequence: 1, startTimeMs: 0, endTimeMs: 1000, reason: 'upload_failed' });
    assert.deepEqual((await recovered.json()).data, firstBody.data);
    assert.equal(calls, 1);

    const pauseFixture = createFixture();
    assert.equal((await request('/sessions', pauseFixture.token, pauseFixture.body)).status, 201);
    const pausePath = '/sessions/' + pauseFixture.body.sessionId;
    providerMode = 'interruptible';
    const startedUpload = new Promise<void>(resolve => { entered = resolve; });
    const pauseAborter = new AbortController();
    const interruptedUpload = request(pausePath + '/chunks', pauseFixture.token, form(1, 0), pauseAborter.signal);
    await startedUpload;
    pauseAborter.abort();
    await assert.rejects(interruptedUpload, { name: 'AbortError' });
    let released;
    for (let attempt = 0; attempt < 40; attempt++) {
      [released] = await db.query('SELECT state, lease_id, result FROM khutbah.chunks WHERE session_id=$1 AND sequence=1',
        [pauseFixture.body.sessionId]);
      if (released?.state === 'retryable') break;
      await delay(25);
    }
    assert.deepEqual(released, { state: 'retryable', lease_id: null, result: null });
    providerMode = 'normal';
    const resumed = await request(pausePath + '/chunks', pauseFixture.token, form(1, 0));
    assert.equal(resumed.status, 200);
    assert.equal((await resumed.json()).data.sequence, 1);
    assert.equal((await request(pausePath + '/end', pauseFixture.token, { mode: 'drain' })).status, 200);

    providerMode = 'rate';
    const limited = await request(session + '/chunks', token, form(2, 1000));
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '2');
    providerMode = 'blocked';
    assert.equal((await request(session + '/chunks', token, form(2, 1000))).status, 422);
    const gapBody = { firstSequence: 2, lastSequence: 2, startTimeMs: 1000, endTimeMs: 2000, reason: 'upload_failed' };
    assert.equal((await request(session + '/gaps', token, gapBody)).status, 200);
    assert.equal((await request(session + '/gaps', token, gapBody)).status, 200);

    await db.query('UPDATE khutbah.ip_quota SET reserved_ms=$1', [config.dailyMinuteLimit * 60_000]);
    const quota = await request(session + '/chunks', token, form(3, 2000));
    assert.equal(quota.status, 429);
    assert.equal((await quota.json()).error, 'daily_quota');
    assert.ok(Number(quota.headers.get('retry-after')) > 0);
    assert.equal((await request(session + '/end', token, { mode: 'drain' })).status, 200);
    const ended = await request(session + '/end', token, { mode: 'cancel' });
    assert.equal((await ended.json()).data.status, 'completed');
    const retained = await request(session + '?afterSequence=0', token);
    assert.equal((await retained.json()).data.transcript.length, 2);

    await db.query('UPDATE khutbah.ip_quota SET reserved_ms=0');
    const expired = createFixture();
    assert.equal((await request('/sessions', expired.token, expired.body)).status, 201);
    await db.query("UPDATE khutbah.sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [expired.body.sessionId]);
    assert.equal((await request('/sessions/' + expired.body.sessionId + '/chunks', expired.token, form(1, 0))).status, 410);
    await db.query('SELECT khutbah.purge()');
    const expiredStatus = await request('/sessions/' + expired.body.sessionId, expired.token);
    assert.equal((await expiredStatus.json()).data.status, 'expired');

    const abandoned = createFixture();
    assert.equal((await request('/sessions', abandoned.token, abandoned.body)).status, 201);
    const abandonedPath = '/sessions/' + abandoned.body.sessionId;
    providerMode = 'holding';
    const leaseEntered = new Promise<void>(resolve => { entered = resolve; });
    const late = request(abandonedPath + '/chunks', abandoned.token, form(1, 0));
    await leaseEntered;
    assert.equal((await request(abandonedPath + '/end', abandoned.token, { mode: 'cancel' })).status, 200);
    unblock();
    assert.equal((await late).status, 409);
    const privateReplay = await request(abandonedPath + '?afterSequence=0', abandoned.token);
    assert.equal(privateReplay.status, 404);

    const stale = createFixture();
    assert.equal((await request('/sessions', stale.token, stale.body)).status, 201);
    const stalePath = '/sessions/' + stale.body.sessionId;
    providerMode = 'holding';
    const staleEntered = new Promise<void>(resolve => { entered = resolve; });
    const staleUpload = request(stalePath + '/chunks', stale.token, form(1, 0));
    await staleEntered;
    await db.query("UPDATE khutbah.chunks SET lease_until=clock_timestamp()-interval '1 second' WHERE session_id=$1", [stale.body.sessionId]);
    providerMode = 'normal';
    assert.equal((await request(stalePath + '/chunks', stale.token, form(1, 0))).status, 200);
    unblock();
    assert.equal((await staleUpload).status, 409);
    const staleView = (await (await request(stalePath, stale.token)).json()).data;
    assert.equal(staleView.nextSequence, 2);
    assert.equal(staleView.usage.processedChunks, 1);
    assert.equal(staleView.usage.providerAttempts, 2);
    assert.equal(staleView.usage.partial, true);

    const localized = createFixture(true, 'fixture', 'bn');
    assert.equal((await request('/sessions', localized.token, localized.body)).status, 201);
    const localizedPath = '/sessions/' + localized.body.sessionId;
    providerMode = 'wrong_language';
    const mismatch = await request(localizedPath + '/chunks', localized.token, form(1, 0));
    assert.equal(mismatch.status, 503);
    assert.equal((await mismatch.json()).error, 'provider_language_mismatch');
    const partialHistory = await request(localizedPath + '?afterSequence=0', localized.token);
    assert.deepEqual((await partialHistory.json()).data.transcript, []);
    providerMode = 'normal';
    const corrected = await request(localizedPath + '/chunks', localized.token, form(1, 0));
    assert.equal(corrected.status, 200);
    assert.equal((await corrected.json()).data.segments[0].translation, 'নিশ্চয়ই আল্লাহ ধৈর্যশীলদের সঙ্গে আছেন।');

    providerMode = 'wrong_language';
    for (let attempt = 0; attempt <= config.maxRetries; attempt++) {
      const response = await request(localizedPath + '/chunks', localized.token, form(2, 1000));
      assert.equal(response.status, attempt === config.maxRetries ? 422 : 503);
    }
    assert.equal((await request(localizedPath + '/gaps', localized.token, gapBody)).status, 200);
    providerMode = 'normal';
    assert.equal((await request(localizedPath + '/chunks', localized.token, form(3, 2000))).status, 200);
    providerMode = 'normal';
    const dailyMs = 1_800_000;
    const ipA = '198.51.100.11';
    const ipB = '198.51.100.12';
    const ipC = '198.51.100.13';
    const ref = randomBytes(32).toString('base64url');
    const startOn = (ip: string, refToken = randomBytes(32).toString('base64url')) => {
      const { token, body } = createFixture(false, 'fixture', 'en', refToken);
      return { token, body, path: '/sessions/' + body.sessionId, response: request('/sessions', token, body, undefined, ip) };
    };
    const silence = (startTimeMs: number, endTimeMs: number, sequence = 1) => ({
      firstSequence: sequence, lastSequence: sequence, startTimeMs, endTimeMs, reason: 'silence',
    });
    const duration = ({ captureUntil, startedAt }: { captureUntil: string; startedAt: string }) =>
      Date.parse(captureUntil) - Date.parse(startedAt);

    const originalNetwork = startOn(ipA, ref);
    const firstSession = await originalNetwork.response;
    assert.equal(firstSession.status, 201);
    const firstSessionData = (await firstSession.json()).data;
    assert.equal(duration(firstSessionData), dailyMs);
    assert.equal(firstSessionData.refToken, undefined);
    const [storedRef] = await db.query('SELECT ref_key FROM khutbah.sessions WHERE id=$1', [originalNetwork.body.sessionId]);
    assert.equal(storedRef.ref_key, refQuotaKey(ref, config.quotaSecret));
    assert.notEqual(storedRef.ref_key, ref);
    assert.equal((await request(originalNetwork.path + '/chunks', originalNetwork.token, form(1, dailyMs), undefined, ipA)).status, 400);

    // Age the dedicated fixture so silence can account for nearly 30 minutes without waiting in real time.
    await db.query(`UPDATE khutbah.sessions SET created_at=created_at-interval '29 minutes 58 seconds',
      capture_until=capture_until-interval '29 minutes 58 seconds', expires_at=expires_at-interval '29 minutes 58 seconds'
      WHERE id=$1`, [originalNetwork.body.sessionId]);
    const longSilence = silence(0, dailyMs - 2_000);
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal((await request(originalNetwork.path + '/gaps', originalNetwork.token, longSilence, undefined, ipA)).status, 200);
    }
    const switchedNetwork = startOn(ipB, ref);
    const remaining = await switchedNetwork.response;
    assert.equal(remaining.status, 201);
    assert.equal(duration((await remaining.json()).data), 2_000);
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal((await request(switchedNetwork.path + '/chunks', switchedNetwork.token, form(1, 0), undefined, ipB)).status, 200);
    }
    assert.equal((await request(switchedNetwork.path + '/gaps', switchedNetwork.token, silence(1_000, 2_000, 2), undefined, ipC)).status, 200);
    const [currentNetwork] = await db.query('SELECT reserved_ms FROM khutbah.ip_quota WHERE ip_key=$1', [ipQuotaKey(ipC, config.quotaSecret)]);
    assert.equal(currentNetwork.reserved_ms, 1_000);
    const exhaustedRef = await startOn(ipC, ref).response;
    assert.equal(exhaustedRef.status, 429);
    assert.equal((await exhaustedRef.json()).error, 'daily_quota');
    assert.ok(Number(exhaustedRef.headers.get('retry-after')) > 0);

    const replacementToken = startOn(ipA);
    assert.equal(duration((await (await replacementToken.response).json()).data), 2_000);
    assert.equal((await request(replacementToken.path + '/gaps', replacementToken.token, silence(0, 2_000), undefined, ipA)).status, 200);
    assert.equal((await startOn(ipA).response).status, 429);

    const concurrentRef = randomBytes(32).toString('base64url');
    const concurrentSessions = [startOn(ipB, concurrentRef), startOn(ipC, concurrentRef)];
    for (const next of concurrentSessions) assert.equal((await next.response).status, 201);
    await db.query('UPDATE khutbah.ip_quota SET reserved_ms=$2 WHERE ip_key=$1',
      [refQuotaKey(concurrentRef, config.quotaSecret), dailyMs - 1_500]);
    const concurrent = await Promise.all(concurrentSessions.map((next, index) =>
      request(next.path + '/chunks', next.token, form(1, 0), undefined, [ipB, ipC][index])));
    assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 429]);

    await db.query('UPDATE khutbah.ip_quota SET day=day-1 WHERE ip_key=$1', [storedRef.ref_key]);
    const reset = await startOn('198.51.100.14', ref).response;
    assert.equal(reset.status, 201);
    assert.equal(duration((await reset.json()).data), dailyMs);

    const adminBase = supabase.url + '/api/v1/admin/khutbah/sessions';
    const search = (filters: object, adminToken: string | null = 'fixture-admin') => fetch(adminBase + '/search', {
      method: 'POST', body: JSON.stringify(filters), headers: {
        'Content-Type': 'application/json', ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
      },
    });
    const transcript = (id: string, afterSequence = 0, adminToken = 'fixture-admin') => fetch(
      `${adminBase}/${id}/transcript?afterSequence=${afterSequence}`, { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    const [anonymous, nonAdmin, ownerToken] = await Promise.all([search({}, null), search({}, 'fixture-member'), search({}, token)]);
    assert.deepEqual([anonymous.status, nonAdmin.status, ownerToken.status], [401, 403, 401]);
    assert.equal(anonymous.headers.get('cache-control'), 'private, no-store');
    assert.equal((await transcript(body.sessionId)).status, 404);
    assert.equal((await transcript(body.sessionId, 0, 'fixture-member')).status, 403);

    const oldClient = createFixture();
    config.adminArchiveEnabled = true;
    assert.equal((await (await fetch(base + '/config')).json()).data.adminArchiveNoticeVersion, 1);
    const outdated = await request('/sessions', oldClient.token, oldClient.body);
    assert.equal(outdated.status, 409);
    assert.equal((await outdated.json()).error, 'archive_notice_required');

    const archiveFixture = createFixture(false, 'fixture', 'bn');
    const archiveId = archiveFixture.body.sessionId;
    const archivePath = '/sessions/' + archiveId;
    const archiveIp = '2001:db8::83';
    assert.equal((await request('/sessions', archiveFixture.token,
      { ...archiveFixture.body, adminArchiveNoticeVersion: 1 }, undefined, archiveIp)).status, 201);
    assert.deepEqual((await (await transcript(archiveId)).json()).data.transcript, []);
    assert.equal((await request(archivePath + '/chunks', archiveFixture.token, form(1, 0), undefined, archiveIp)).status, 200);

    const activeResult = await search({ ipAddress: '2001:db8:0:0:0:0:0:83', status: 'active' });
    assert.equal(activeResult.headers.get('cache-control'), 'private, no-store');
    const [active] = (await activeResult.json()).data.items;
    assert.equal(active.ipAddress, archiveIp);
    assert.equal(active.recordedDurationMs, 1_000);
    assert.match(active.khutbaRefId, /^khb_[a-f0-9]{64}$/);
    assert.ok(!('refToken' in active) && !('ip_key' in active) && !('owner_hash' in active));
    assert.equal((await search({ ipAddress: 'not-an-ip' })).status, 400);
    assert.equal((await search({ cursor: 'bad' })).status, 400);

    const sameRef = createFixture(false, 'fixture', 'bn', archiveFixture.body.refToken);
    const ipv4 = '192.0.2.33';
    assert.equal((await request('/sessions', sameRef.token, { ...sameRef.body, adminArchiveNoticeVersion: 1 },
      undefined, '::ffff:' + ipv4)).status, 201);
    const sameBrowser: Awaited<ReturnType<KhutbahAdminService['search']>>['items'] =
      (await (await search({ khutbaRefId: active.khutbaRefId })).json()).data.items;
    assert.equal(sameBrowser.length, 2);
    assert.equal(sameBrowser.find(item => item.sessionId === sameRef.body.sessionId)?.ipAddress, ipv4);
    assert.equal((await (await search({ sessionId: archiveId, ipAddress: ipv4 })).json()).data.items.length, 0);

    assert.equal((await request(archivePath + '/end', archiveFixture.token, { mode: 'drain' }, undefined, archiveIp)).status, 200);
    assert.equal((await request(archivePath + '?afterSequence=0', archiveFixture.token, undefined, undefined, archiveIp)).status, 404);
    const saved = await transcript(archiveId);
    assert.equal(saved.headers.get('cache-control'), 'private, no-store');
    const savedData = (await saved.json()).data;
    assert.equal(savedData.session.status, 'completed');
    assert.equal(Date.parse(savedData.session.transcriptExpiresAt) - Date.parse(savedData.session.endedAt), 86_400_000);
    assert.equal(savedData.transcript[0].segments[0].translation, 'নিশ্চয়ই আল্লাহ ধৈর্যশীলদের সঙ্গে আছেন।');
    assert.equal(savedData.transcript[0].usage, undefined);

    await db.query(`INSERT INTO khutbah.chunks (session_id, sequence, state, fingerprint, result)
      SELECT session_id, n, state, fingerprint, jsonb_set(result, '{sequence}', to_jsonb(n)) FROM khutbah.chunks
      CROSS JOIN generate_series(2, 26) n WHERE session_id=$1 AND sequence=1`, [archiveId]);
    const firstPage = (await (await transcript(archiveId)).json()).data;
    assert.equal(firstPage.transcript.length, 25);
    assert.equal(firstPage.afterSequence, 25);
    const finalPage: Awaited<ReturnType<KhutbahAdminService['transcript']>> =
      (await (await transcript(archiveId, firstPage.afterSequence)).json()).data;
    assert.deepEqual(finalPage.transcript.map(part => part.sequence), [26]);
    assert.equal(finalPage.afterSequence, null);

    const seeded = Array.from({ length: 26 }, () => randomUUID());
    await db.query(`INSERT INTO khutbah.sessions (id, owner_hash, ip_key, target_language, client_ip, created_at, capture_until, expires_at)
      SELECT id, $2, 'fixture', 'en', '192.0.2.79', statement_timestamp(), statement_timestamp(), statement_timestamp()
      FROM unnest($1::uuid[]) ids(id)`, [seeded, Buffer.alloc(32)]);
    const pageA = (await (await search({ ipAddress: '192.0.2.79', status: 'expired' })).json()).data;
    const pageB = (await (await search({ ipAddress: '192.0.2.79', status: 'expired', cursor: pageA.nextCursor })).json()).data;
    assert.equal(pageA.items.length, 25);
    assert.equal(pageB.items.length, 1);
    assert.deepEqual([...pageA.items, ...pageB.items].map(item => item.sessionId), seeded.sort().reverse());

    await db.query('SELECT khutbah.purge()');
    assert.equal((await transcript(archiveId)).status, 200);
    await db.query("UPDATE khutbah.sessions SET admin_archive_until=clock_timestamp()-interval '1 second' WHERE id=$1", [archiveId]);
    assert.equal((await transcript(archiveId)).status, 404);
    const expiredArchive = (await (await search({ sessionId: archiveId })).json()).data.items[0];
    assert.equal(expiredArchive.transcriptStatus, 'expired');
    const [beforePurge] = await db.query('SELECT result IS NOT NULL AS has_text FROM khutbah.chunks WHERE session_id=$1 AND sequence=1', [archiveId]);
    assert.equal(beforePurge.has_text, true);
    await db.query('SELECT khutbah.purge()');
    const [afterPurge] = await db.query('SELECT result IS NOT NULL AS has_text FROM khutbah.chunks WHERE session_id=$1 AND sequence=1', [archiveId]);
    assert.equal(afterPurge.has_text, false);
    assert.equal((await request(session + '?afterSequence=0', token)).status, 200);

    await db.query("UPDATE khutbah.sessions SET created_at=clock_timestamp()-interval '31 days' WHERE id=$1", [archiveId]);
    assert.equal((await (await search({ sessionId: archiveId })).json()).data.items.length, 0);
    await db.query('SELECT khutbah.purge()');
    assert.deepEqual(await db.query('SELECT client_ip FROM khutbah.sessions WHERE id=$1', [archiveId]), []);
    console.log('PASS Admin authorization, exact search, stable pagination, archival notice, private transcript access, and retention cleanup.');
    console.log('PASS Nest HTTP + PostgreSQL. Language retries, upload abort and replay, 30-minute cap, cross-network and rotating-token quotas, concurrency, and UTC reset.');
  } finally {
    await app.close();
    await db.undoLastMigration();
    await db.undoLastMigration();
    await db.undoLastMigration();
    await db.undoLastMigration();
    await db.destroy();
  }
}

main().catch(async error => {
  console.error(error instanceof Error ? error.message : 'Integration failed');
  if (db.isInitialized) await db.destroy();
  process.exitCode = 1;
});

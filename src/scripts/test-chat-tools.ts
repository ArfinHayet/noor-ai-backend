import 'reflect-metadata';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import axios from 'axios';
import type { RequestHandler } from 'express';
import { DataSource } from 'typeorm';
import { AppModule } from '../app.module';
import { ChatMedia, StreamChunk } from '../chat/chat.service';
import { MessageLogService } from '../chat/services/message-log.service';
import { GeminiService, MessageIntent } from '../gemini/gemini.service';
import { McpService } from '../mcp/mcp.service';
import { ISLAMIC_TOOLS } from '../mcp/tools/islamic.tools';
import { GeminiKeyService } from '../rag/services/gemini-key.service';
import { RagService } from '../rag/rag.service';

interface ExpectedMedia {
  type: ChatMedia['type'];
  surahNumber: number;
  startAyah: number;
  endAyah: number;
}

interface TestCase {
  question: string;
  tools: string[];
  media?: ExpectedMedia;
  replyPattern?: RegExp;
  expectedGregorianDate?: string;
}

const CASES: TestCase[] = [
  { question: 'What are the prayer times today in Dhaka, Bangladesh?', tools: ['get_prayer_times'] },
  { question: 'What is today’s Hijri date in the Islamic calendar?', tools: ['get_hijri_calendar'] },
  {
    question: 'Convert 15 March 2024 from the Gregorian calendar to the Hijri calendar.',
    tools: ['get_hijri_calendar'], expectedGregorianDate: '15-03-2024',
  },
  { question: 'Show me one Quran verse about patience, with its chapter and verse number.', tools: ['search_quran_by_topic'] },
  {
    question: 'Find an authentic hadith about the importance of intentions and include its collection and hadith number.',
    tools: ['search_hadith_by_topic'],
  },
  {
    question: 'What do the Quran and authentic hadith say about patience? Give an example from each source.',
    tools: ['search_quran_by_topic', 'search_hadith_by_topic'],
  },
  {
    question: 'Display Al-Fatihah ayahs 1–3 in Arabic with the English translation. Do not play audio.',
    tools: ['get_quran_passage'], replyPattern: /\(1:1\)[\s\S]*\(1:2\)[\s\S]*\(1:3\)/,
  },
  {
    question: 'Recite Al-Fatihah ayah 1 for me.', tools: ['get_quran_recitation'],
    media: { type: 'quran_recitation', surahNumber: 1, startAyah: 1, endAyah: 1 },
  },
  {
    question: 'Show Al-Ikhlas ayah 1 and explain it using the stored tafsir.',
    tools: ['get_quran_passage', 'get_tafsir'],
    media: { type: 'quran_tafsir', surahNumber: 112, startAyah: 1, endAyah: 1 },
  },
  {
    question: 'Show and play Al-Baqarah ayah 255.', tools: ['get_quran_passage', 'get_quran_recitation'],
    media: { type: 'quran_recitation', surahNumber: 2, startAyah: 255, endAyah: 255 },
    replyPattern: /\(2:255\)/,
  },
];

interface ToolOutcome {
  status: 'ok' | 'empty' | 'error';
  evidence: string[];
}

interface ToolCall {
  name: string;
  origin: 'gemini' | 'server';
  input: Record<string, string>;
  outcome?: ToolOutcome;
  durationMs?: number;
}

interface CaseReport {
  question: string;
  expectedTools: string[];
  calls: ToolCall[];
  errors: string[];
  media: ChatMedia[];
  events: Partial<Record<StreamChunk['type'], number>>;
  reply: string;
  intent?: MessageIntent;
  httpStatus?: number;
  durationMs?: number;
  source?: 'cache' | 'model';
}

type ToolResult = Awaited<ReturnType<McpService['executeTool']>>;

function summarizeTool(name: string, result: ToolResult): ToolOutcome {
  if (Array.isArray(result)) {
    return { status: result.length ? 'ok' : 'empty', evidence: result.map(({ reference }) => reference) };
  }
  if ('error' in result && typeof result.error === 'string') return { status: 'error', evidence: [result.error] };
  if ('found' in result && result.found === false) return { status: 'empty', evidence: [result.message] };
  if ('passage' in result && 'verses' in result && typeof result.passage === 'object' && Array.isArray(result.verses)) {
    const { surahNumber, startAyah, endAyah } = result.passage;
    return { status: result.verses.length ? 'ok' : 'empty', evidence: [`${surahNumber}:${startAyah}–${endAyah}`, `${result.verses.length} verse(s)`] };
  }
  if ('media' in result && result.media && typeof result.media === 'object') {
    const { type, surahNumber, startAyah, endAyah } = result.media;
    return { status: 'ok', evidence: [type, `${surahNumber}:${startAyah ?? 'all'}–${endAyah ?? 'all'}`] };
  }
  if (name === 'get_prayer_times' && 'Fajr' in result && typeof result.Fajr === 'string') {
    const prayers = ['Fajr', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'];
    const evidence = prayers.filter((prayer) => result[prayer]).map((prayer) => `${prayer} ${result[prayer]}`);
    return { status: evidence.length === prayers.length ? 'ok' : 'empty', evidence };
  }
  if ('gregorianToHijri' in result && result.gregorianToHijri && typeof result.gregorianToHijri === 'object') {
    const { gregorian, hijri } = result.gregorianToHijri;
    return { status: 'ok', evidence: [`${gregorian.date} → ${hijri.date} AH`] };
  }
  return { status: 'empty', evidence: ['reply' in result ? String(result.reply) : 'No recognized tool result'] };
}

function validateCase(test: TestCase, report: CaseReport): void {
  if (report.events.done !== 1) report.errors.push('Expected exactly one done event');
  if (!report.reply.trim()) report.errors.push('Expected a text reply');
  for (const name of test.tools) {
    if (!report.calls.some((call) => call.name === name && call.outcome?.status === 'ok')) {
      report.errors.push(`Missing successful ${name} call`);
    }
  }
  for (const call of report.calls) {
    if (call.outcome?.status === 'error') report.errors.push(`${call.name}: ${call.outcome.evidence.join('; ')}`);
  }
  if (test.replyPattern && !test.replyPattern.test(report.reply)) report.errors.push('Expected exact passage references in the reply');
  const expectedGregorianDate = test.expectedGregorianDate;
  if (expectedGregorianDate && !report.calls.some((call) =>
    call.name === 'get_hijri_calendar' && call.input.gregorianDate === expectedGregorianDate
      && call.outcome?.evidence.some((item) => item.startsWith(expectedGregorianDate)),
  )) report.errors.push(`Expected conversion from ${expectedGregorianDate}`);

  const expectedMedia = test.media;
  if (expectedMedia && !report.media.some((media) =>
    media.type === expectedMedia.type && media.surahNumber === expectedMedia.surahNumber
      && media.startAyah === expectedMedia.startAyah && media.endAyah === expectedMedia.endAyah
      && (media.type !== 'quran_recitation' || Boolean(media.audioUrl)),
  )) report.errors.push(`Missing expected ${expectedMedia.type} media for ${expectedMedia.surahNumber}:${expectedMedia.startAyah}–${expectedMedia.endAyah}`);
  if (expectedMedia?.type !== 'quran_recitation' && report.media.some((media) => media.type === 'quran_recitation')) {
    report.errors.push('Unexpected Quran audio');
  }
}

async function main(): Promise<void> {
  const declaredTools = ISLAMIC_TOOLS.map(({ name }) => name);
  const expectedTools = new Set(CASES.flatMap(({ tools }) => tools));
  if (CASES.length !== 10 || declaredTools.some((name) => !expectedTools.has(name)) || expectedTools.size !== declaredTools.length) {
    throw new Error('Expected ten cases covering every registered chat tool');
  }

  // This isolated Nest instance uses live reads and never changes the shared cache or key pool.
  RagService.prototype.onModuleInit = async () => undefined;
  GeminiKeyService.prototype.onModuleInit = async () => undefined;
  axios.defaults.timeout = 12000;
  const app = await NestFactory.create(AppModule, { logger: ['error'], abortOnError: false });
  try {
    const config = app.get(ConfigService);
    if (!config.get<string>('gemini.apiKey')) throw new Error('GEMINI_API_KEY is required');
    config.set('turnstile.secretKey', ''); // Use the local-only test server without a captcha.
    const rag = app.get(RagService);
    rag.searchSimilar = async () => null;
    rag.saveToCache = async () => undefined;
    const keys = app.get(GeminiKeyService);
    keys.getNextKey = async () => null;
    keys.getStats = async () => ({ total: 0, active: 0, rateLimited: 0 });

    const source = app.get(DataSource);
    source.query = async (sql, args) => {
      const runner = source.createQueryRunner();
      try {
        await runner.startTransaction();
        await runner.query('SET TRANSACTION READ ONLY');
        await runner.query('SET LOCAL statement_timeout = 12000');
        return await runner.query(sql, args);
      } finally {
        try {
          if (runner.isTransactionActive) await runner.rollbackTransaction();
        } finally {
          await runner.release();
        }
      }
    };
    const [{ readOnly }] = await source.query<Array<{ readOnly: string }>>(
      `SELECT current_setting('transaction_read_only') AS "readOnly"`,
    );
    if (readOnly !== 'on') throw new Error('Expected a read-only database transaction');

    const traces = new AsyncLocalStorage<{ report: CaseReport; inGemini: boolean }>();
    const pending = new Map<string, CaseReport>();
    const traceRequest: RequestHandler = (req, _res, next) => {
      const report = pending.get(req.get('x-noor-smoke-case') ?? '');
      if (report) traces.run({ report, inGemini: false }, next);
      else next();
    };
    app.use(traceRequest);
    app.get(MessageLogService).log = async ({ failureReason }) => {
      if (failureReason) traces.getStore()?.report.errors.push(failureReason);
    };

    const gemini = app.get(GeminiService);
    const classify = gemini.classifyIntent.bind(gemini);
    gemini.classifyIntent = async (question) => {
      const result = await classify(question);
      const trace = traces.getStore();
      if (trace) trace.report.intent = result.intent;
      return result;
    };
    const stream = gemini.runAgenticLoopStream.bind(gemini);
    gemini.runAgenticLoopStream = async function* (...args) {
      const trace = traces.getStore();
      if (trace) trace.inGemini = true;
      try {
        yield* stream(...args);
      } finally {
        if (trace) trace.inGemini = false;
      }
    };

    const mcp = app.get(McpService);
    const execute = mcp.executeTool.bind(mcp);
    mcp.executeTool = async (name, input, context) => {
      const trace = traces.getStore();
      const call: ToolCall = { name, input: { ...input }, origin: trace?.inGemini ? 'gemini' : 'server' };
      trace?.report.calls.push(call);
      const start = Date.now();
      try {
        const result = await execute(name, input, context);
        call.outcome = summarizeTool(name, result);
        return result;
      } catch (error) {
        call.outcome = { status: 'error', evidence: [(error as Error).message] };
        throw error;
      } finally {
        call.durationMs = Date.now() - start;
      }
    };

    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.listen(0, '127.0.0.1');
    const endpoint = `${await app.getUrl()}/api/v1/chat/stream`;
    const reports: CaseReport[] = [];
    const startedAt = new Date().toISOString();

    for (const [index, test] of CASES.entries()) {
      const report: CaseReport = {
        question: test.question, expectedTools: test.tools, calls: [], errors: [], media: [], events: {}, reply: '',
      };
      const id = randomUUID();
      pending.set(id, report);
      const start = Date.now();
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json', 'x-noor-smoke-case': id,
            'x-vercel-ip-city': 'Dhaka', 'x-vercel-ip-country': 'Bangladesh',
          },
          body: JSON.stringify({ userId: id, message: test.question }),
          signal: AbortSignal.timeout(40000),
        });
        report.httpStatus = response.status;
        const body = await response.text();
        if (!response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
          throw new Error(`Expected an SSE response, received HTTP ${response.status}`);
        }
        for (const line of body.split(/\r?\n/)) {
          if (!line.startsWith('data: ')) continue;
          const event = JSON.parse(line.slice(6)) as StreamChunk;
          report.events[event.type] = (report.events[event.type] ?? 0) + 1;
          if (event.type === 'chunk') report.reply += event.text;
          if (event.type === 'media') report.media.push(event.media);
          if (event.type === 'error') report.errors.push(event.message);
          if (event.type === 'done') report.source = event.source;
        }
        validateCase(test, report);
      } catch (error) {
        report.errors.push((error as Error).message);
      } finally {
        report.durationMs = Date.now() - start;
        pending.delete(id);
      }
      reports.push(report);
      console.error(`${report.errors.length ? 'FAIL' : 'PASS'} ${index + 1}/${CASES.length} ${test.question}`);
    }

    const coverage = declaredTools.map((name) => {
      const calls = reports.flatMap((report) => report.calls.filter((call) => call.name === name));
      const successfulCalls = calls.filter((call) => call.outcome?.status === 'ok').length;
      return { name, calls: calls.length, successfulCalls };
    });
    const passed = reports.filter((report) => report.errors.length === 0).length;
    console.log(JSON.stringify({
      startedAt, model: config.get<string>('gemini.chatModel'), endpoint: '/api/v1/chat/stream',
      passed, total: reports.length, coverage, cases: reports,
    }, null, 2));
    if (passed !== reports.length || coverage.some((tool) => tool.successfulCalls === 0)) process.exitCode = 1;
  } finally {
    await app.close();
  }
}

void main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});

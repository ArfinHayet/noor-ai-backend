import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Content, GoogleGenerativeAI } from '@google/generative-ai';
import { DataSource } from 'typeorm';
import axios from 'axios';
import { ChatService, ChatMedia } from '../chat/chat.service';
import { GeminiService, GeminiMessage, GeminiTool } from '../gemini/gemini.service';
import { McpService } from '../mcp/mcp.service';
import { QURAN_SURAHS } from '../mcp/quran-catalog';
import {
  canPlayQuran, normalizePassageName, parseQuranRequest, QuranPassageResolver,
  QuranRequest, quranPassageResolver, ToolExecutionContext,
} from '../mcp/quran-request';
import { RagService, QuranPassageRow } from '../rag/rag.service';
import { GeminiKeyService } from '../rag/services/gemini-key.service';
import { ISLAMIC_TOOLS } from '../mcp/tools/islamic.tools';

Logger.overrideLogger(false);
const config = new ConfigService({ gemini: { apiKey: 'test-key' } });
const keys = {
  getStats: async () => ({ total: 0 }), getNextKey: async () => null,
} as unknown as GeminiKeyService;
const originalModelFactory = GoogleGenerativeAI.prototype.getGenerativeModel;
function installModel(model: unknown): void {
  GoogleGenerativeAI.prototype.getGenerativeModel = () => model as ReturnType<typeof originalModelFactory>;
}
function request(value: string | null, mode: QuranRequest['mode'] = 'text', start = 1, end = 7): QuranRequest {
  return {
    mode, target: value ? { kind: 'surah_name', value } : null,
    ayahs: { kind: 'range', start, end }, needsExplanation: false,
  };
}
function context(quranRequest: QuranRequest, language = 'en'): ToolExecutionContext {
  return { quran: { request: quranRequest, resolution: quranPassageResolver.resolve(quranRequest) }, language };
}
function rowsFor(number: number, start: number, end: number): QuranPassageRow[] {
  return Array.from({ length: end - start + 1 }, (_, index) => ({
    chapter_number: number, chapter_name: 'Fixture', verse_number: start + index,
    text_ar: `نص ${start + index}`, translation: `Stored translation ${start + index}`,
  }));
}

let passed = 0;
async function test(name: string, run: () => void | Promise<void>): Promise<void> {
  await run();
  passed++;
  console.log(`PASS ${name}`);
}

async function main(): Promise<void> {
  await test('canonical catalog, Arabic/Bengali keys, and unknown targets', () => {
    assert.equal(QURAN_SURAHS.length, 114);
    assert.equal(QURAN_SURAHS.reduce((total, row) => total + row.verseCount, 0), 6236);
    for (const row of QURAN_SURAHS) {
      for (const value of [row.name_ar, row.name_en, row.name_bn, ...row.aliases]) {
        assert.ok(normalizePassageName(value));
        const resolution = quranPassageResolver.resolve({ ...request(value), ayahs: { kind: 'all' } });
        assert.equal(resolution.status, 'resolved', value);
        if (resolution.status === 'resolved') assert.equal(resolution.passage.surahNumber, row.surah_number, value);
      }
    }
    for (const value of ['Allah', 'الف', 'Fatihx', 'the first seven ayahs']) {
      assert.equal(quranPassageResolver.resolve(request(value)).status, 'clarification');
    }
    const duplicate = { ...QURAN_SURAHS[1], aliases: ['Fatihah'] };
    const ambiguous = new QuranPassageResolver([QURAN_SURAHS[0], duplicate], []);
    assert.equal(ambiguous.resolve(request('Fatihah')).status, 'clarification');
    assert.throws(() => new QuranPassageResolver([{ ...QURAN_SURAHS[0], aliases: ['---'] }], []));
  });

  await test('named passages, last ayahs, and invalid bounds', () => {
    for (const [value, chapter, start, end] of [
      ['Ayatul Kursi', 2, 255, 255], ['Amanar Rasulu', 2, 285, 286],
      ['Rabbana atina fid-dunya hasanah', 2, 201, 201], ['dua of Yunus', 21, 87, 87],
    ] as const) {
      const result = quranPassageResolver.resolve({ ...request(value, 'audio'), ayahs: { kind: 'all' } });
      assert.equal(result.status, 'resolved');
      if (result.status === 'resolved') {
        assert.deepEqual([result.passage.surahNumber, result.passage.startAyah, result.passage.endAyah], [chapter, start, end]);
      }
    }
    const last = quranPassageResolver.resolve({ ...request('Al-Baqarah'), ayahs: { kind: 'last', count: 2 } });
    assert.equal(last.status, 'resolved');
    if (last.status === 'resolved') assert.equal(last.passage.startAyah, 285);
    for (const [start, end] of [[0, 7], [1, 8], [7, 1], [1.5, 3], [NaN, 3]]) {
      assert.equal(quranPassageResolver.resolve(request('Al-Fatihah', 'text', start, end)).status, 'invalid_range');
    }
    for (const count of [0, -1, 1.5, 300]) {
      assert.equal(quranPassageResolver.resolve({ ...request('Al-Baqarah'), ayahs: { kind: 'last', count } }).status, 'invalid_range');
    }
    assert.equal(quranPassageResolver.resolve(request('Ayatul Kursi')).status, 'clarification');
  });

  await test('model extraction validation, explicit chapter numbers, and mode guards', () => {
    assert.throws(() => parseQuranRequest(request('Al-Fatihah'), 'Display the first 7 Ayats of Allah'));
    assert.throws(() => parseQuranRequest({ ...request('Allah'), mode: 'video' }, 'Show Allah'));
    const fractional = parseQuranRequest({ ...request('Al-Fatihah'), ayahs: { kind: 'range', start: 1.2, end: 7 } }, 'Show Al-Fatihah');
    assert.ok(fractional);
    assert.equal(quranPassageResolver.resolve(fractional).status, 'invalid_range');
    const numeric = { ...request('7'), target: { kind: 'surah_number', value: '7' } };
    assert.throws(() => parseQuranRequest(numeric, 'Show the first 7 ayahs'));
    assert.ok(parseQuranRequest(numeric, 'Show Surah 7 ayahs 1 to 7'));
    assert.ok(parseQuranRequest(numeric, 'Show 7:1'));
    assert.ok(parseQuranRequest(numeric, '显示第7章'));
    assert.ok(parseQuranRequest({ ...numeric, target: { kind: 'surah_number', value: '٧' } }, 'اعرض سورة رقم ٧'));
    assert.ok(parseQuranRequest({ ...numeric, target: { kind: 'surah_number', value: '২' } }, 'সূরা ২ দেখাও'));
    assert.equal(parseQuranRequest(request('Al-Fatihah', 'audio'), 'Display Al-Fatihah')?.mode, 'text');
    assert.equal(parseQuranRequest(request('Al-Fatihah', 'both'), 'Show Al-Fatihah, do not play audio')?.mode, 'text');
    assert.equal(parseQuranRequest(request('Al-Fatihah', 'both'), 'Show and play Al-Fatihah')?.mode, 'both');
    assert.equal(parseQuranRequest(request('Al-Fatihah', 'audio'), 'Read Al-Fatihah')?.mode, 'text');
    assert.equal(parseQuranRequest(request('Al-Fatihah', 'audio'), 'Read Al-Fatihah aloud')?.mode, 'audio');
  });

  const databaseCalls: Array<{ number: number; start: number; end: number; language: string }> = [];
  const rag = {
    getQuranPassage: async (number: number, start: number, end: number, language: string) => {
      databaseCalls.push({ number, start, end, language });
      return rowsFor(number, start, end);
    },
    getQuranTafsir: async (_number: number, start: number) => [{ verse_number: start, text_plain: 'Stored tafsir' }],
    searchSimilar: async () => { throw new Error('Quran requests must bypass similarity cache'); },
    saveToCache: async () => { throw new Error('Quran requests must not be cached'); },
  } as unknown as RagService;
  const mcp = new McpService(config, rag, keys);
  const calls: string[] = [];
  const execute = mcp.executeTool.bind(mcp);
  mcp.executeTool = async (name, input, executionContext) => {
    calls.push(name);
    return execute(name, input, executionContext);
  };
  const gemini = new GeminiService(config, mcp, keys);
  const chat = new ChatService(gemini, rag, mcp);

  interface Scenario {
    message: string; request: QuranRequest; language?: 'ar' | 'bn';
    audio?: boolean; text?: boolean; clarification?: boolean; invalidRange?: boolean;
  }
  const scenarios: Scenario[] = [
    { message: 'Display the first 7 Ayats of Allah', request: request('Allah'), clarification: true },
    { message: 'Recite the first 7 Ayats of Allah', request: request('Allah', 'audio'), clarification: true },
    { message: 'Display Al-Fatihah 1–7', request: request('Al-Fatihah'), text: true },
    { message: 'Recite Al-Fatihah 1–7', request: request('Al-Fatihah', 'audio'), audio: true },
    { message: 'Show and play Al-Fatihah 1–7', request: request('Al-Fatihah', 'both'), audio: true, text: true },
    { message: 'Show Al-Fatihah; do not play audio', request: request('Al-Fatihah', 'both'), text: true },
    { message: 'Play Quran', request: { ...request(null, 'audio'), ayahs: { kind: 'all' } }, clarification: true },
    { message: 'Display the first seven ayahs', request: request(null), clarification: true },
    { message: 'Recite Ayatul Kursi', request: { ...request('Ayatul Kursi', 'audio'), ayahs: { kind: 'all' } }, audio: true },
    { message: 'Display Fatihx', request: request('Fatihx'), clarification: true },
    { message: 'اعرض الفاتحة', request: request('الفاتحة'), language: 'ar', text: true },
    { message: 'আল-ফাতিহা দেখাও', request: request('আল-ফাতিহা'), language: 'bn', text: true },
    { message: 'Display Al-Fatihah 7 to 1', request: request('Al-Fatihah', 'text', 7, 1), invalidRange: true },
    { message: 'Display Al-Fatihah ayahs 1.5 to 3', request: request('Al-Fatihah', 'text', 1.5, 3), invalidRange: true },
    { message: 'Display Al-Fatihah 1 to 8', request: request('Al-Fatihah', 'text', 1, 8), invalidRange: true },
    { message: 'Display last two ayahs of Al-Baqarah', request: { ...request('Al-Baqarah'), ayahs: { kind: 'last', count: 2 } }, text: true },
  ];

  for (const scenario of scenarios) {
    for (const streaming of [false, true]) {
      await test(`${streaming ? 'stream' : 'chat'}: ${scenario.message}`, async () => {
        installModel({ generateContent: async () => ({ response: { text: () => JSON.stringify({
          intent: scenario.request.mode === 'text' ? 'quran_text' : 'quran_recitation',
          language: scenario.language ?? 'en', quranRequest: scenario.request,
        }) } }) });
        calls.length = 0;
        databaseCalls.length = 0;
        const userId = `case-${passed}`;
        let reply = '';
        let media: ChatMedia | undefined;
        if (streaming) {
          for await (const event of chat.chatStream(userId, scenario.message)) {
            assert.notEqual(event.type, 'error');
            if (event.type === 'chunk') reply += event.text;
            if (event.type === 'media') {
              assert.ok(scenario.audio, 'unexpected streaming media');
              media = event.media;
            }
          }
        } else {
          const result = await chat.chat(userId, scenario.message);
          reply = result.reply; media = result.media;
        }
        assert.ok(reply.trim());
        assert.equal(media?.type === 'quran_recitation', !!scenario.audio);
        assert.equal(calls.includes('get_quran_recitation'), !!scenario.audio);
        if (scenario.message.includes('Allah')) {
          assert.match(reply, /There is no surah named “Allah/);
          assert.match(reply, /first seven ayahs/);
          assert.doesNotMatch(reply, /Fatihah|Mishary/);
        }
        if (scenario.clarification || scenario.invalidRange) {
          assert.equal(databaseCalls.length, 0);
          assert.equal(calls.length, 0);
        }
        if (scenario.text) {
          assert.equal(databaseCalls.length, 1);
          const { number, start, end } = databaseCalls[0];
          const references = Array.from(reply.matchAll(/\((\d+):(\d+)\)/g), (match) => [Number(match[1]), Number(match[2])]);
          assert.deepEqual(references, Array.from({ length: end - start + 1 }, (_, index) => [number, start + index]));
          if (scenario.language === 'ar') assert.doesNotMatch(reply, /Stored translation/);
          else assert.match(reply, /Stored translation/);
        }
        const history = (chat as unknown as { history: Map<string, GeminiMessage[]> }).history.get(userId)!;
        assert.deepEqual(history.map((entry) => entry.role), ['user', 'model']);
      });
    }
  }

  await test('dispatcher blocks forged audio and ignores forged references', async () => {
    assert.equal(canPlayQuran(context(request('Al-Fatihah'))), false);
    for (const executionContext of [undefined, context(request('Allah', 'audio')), context(request('Al-Fatihah'))]) {
      const result = await execute('get_quran_recitation', { surahNumber: '1' }, executionContext);
      assert.ok('error' in result);
      assert.ok(!('media' in result));
    }
    const result = await execute('get_quran_recitation', { surahNumber: '2', startAyah: '255' }, context(request('Al-Fatihah', 'audio')));
    assert.ok('media' in result && typeof result.media === 'object' && result.media?.surahNumber === 1);
    assert.ok('media' in result && typeof result.media === 'object' && result.media?.startAyah === 1);
    const text = await execute('get_quran_passage', { surahNumber: '2' }, context(request('Al-Fatihah')));
    assert.ok('verses' in text);
    if ('verses' in text && Array.isArray(text.verses)) assert.deepEqual(text.verses.map((verse) => verse.ayahNumber), [1, 2, 3, 4, 5, 6, 7]);
  });

  await test('missing/duplicate rows and absent translations', async () => {
    const original = rag.getQuranPassage;
    try {
      for (const broken of [rowsFor(1, 1, 6), [...rowsFor(1, 1, 6), rowsFor(1, 1, 1)[0]]]) {
        rag.getQuranPassage = async () => broken;
        const result = await execute('get_quran_passage', {}, context(request('Al-Fatihah')));
        assert.ok('reply' in result && /unavailable/.test(String(result.reply)));
        assert.ok(!('verses' in result));
      }
      rag.getQuranPassage = async () => rowsFor(1, 1, 7).map((row) => ({ ...row, translation: null }));
      const missing = await execute('get_quran_passage', {}, context(request('Al-Fatihah')));
      assert.ok('reply' in missing && /Translation unavailable/.test(String(missing.reply)));
      assert.ok('verses' in missing);
      rag.getQuranPassage = async () => { throw new Error('database unavailable'); };
      const failure = await execute('get_quran_passage', {}, context(request('Al-Fatihah')));
      assert.ok('reply' in failure && /unavailable/.test(String(failure.reply)));
    } finally { rag.getQuranPassage = original; }
  });

  await test('exact SQL is parameterized, ordered, and independent of embeddings', async () => {
    let query = '';
    let parameters: unknown[] | undefined;
    const dataSource = { query: async (sql: string, args?: unknown[]) => {
      query = sql; parameters = args;
      return [{ ...rowsFor(1, 1, 1)[0], chapter_number: '1', verse_number: '1' }];
    } } as unknown as DataSource;
    const repository = {} as ConstructorParameters<typeof RagService>[0];
    const service = new RagService(repository, {} as never, {} as never, {} as never, dataSource, config);
    const result = await service.getQuranPassage(1, 1, 7, 'en; DROP TABLE quran_verses');
    assert.match(query, /text_en AS translation/);
    assert.match(query, /ORDER BY verse_number ASC/);
    assert.doesNotMatch(query, /embedding|DROP/);
    assert.deepEqual(parameters, [1, 1, 7]);
    assert.equal(result[0].verse_number, 1);
  });

  await test('tafsir uses strict catalog and rejects invalid ranges', async () => {
    const unknown = await execute('get_tafsir', { surahName: 'Allah' });
    assert.ok('reply' in unknown && /no surah named/.test(String(unknown.reply)));
    const invalid = await execute('get_tafsir', { surahNumber: '1', startAyah: '7', endAyah: '1' });
    assert.ok('reply' in invalid && /whole-number/.test(String(invalid.reply)));
    const valid = await execute('get_tafsir', { surahName: 'الفاتحة', startAyah: '1', endAyah: '1' });
    assert.ok('reply' in valid && /Stored tafsir/.test(String(valid.reply)));
  });

  await test('classification failure never authorizes playback', async () => {
    installModel({ generateContent: async () => { throw new Error('classification unavailable'); } });
    const analysis = await gemini.classifyIntent('Play Surah Yasin');
    assert.equal(analysis.quranRequest, null);
    assert.equal(analysis.intent, 'general');
    assert.equal(canPlayQuran({ quran: null }), false);
  });

  for (const streaming of [false, true]) {
    await test(`${streaming ? 'stream' : 'chat'} replays signed tool turns in Gemini requests`, async () => {
      const userTurn = { role: 'user' as const, parts: [{ text: 'Show evidence and prayer times' }] };
      const parallelParts = [
        {
          functionCall: { name: 'search_quran_by_topic', args: { keyword: 'patience' }, id: 'q1' },
          thoughtSignature: 'cXVyb24=',
        },
        { functionCall: { name: 'search_hadith_by_topic', args: { keyword: 'patience' }, id: 'h1' } },
        { text: '' },
      ];
      const prayerParts = [
        { functionCall: { name: 'get_prayer_times', args: { city: 'Dhaka', country: 'Bangladesh' } }, thoughtSignature: 'cHJheWVy' },
        { text: '' },
      ];
      const answerParts = [
        { thought: true, text: 'Internal model text' },
        { text: 'The evidence ' },
        { text: 'and prayer times are available.' },
      ];
      const turns = [parallelParts, prayerParts, answerParts];
      const requests: Content[][] = [];
      const toolCalls: Array<{ name: string; args: Record<string, string> }> = [];
      const service = new GeminiService(config, {
        executeTool: async (name: string, args: Record<string, string>) => {
          toolCalls.push({ name, args });
          return { source: name };
        },
      } as unknown as McpService, keys);

      const originalFetch = globalThis.fetch;
      const previousModelFactory = GoogleGenerativeAI.prototype.getGenerativeModel;
      GoogleGenerativeAI.prototype.getGenerativeModel = originalModelFactory;
      try {
        globalThis.fetch = async (url, init) => {
          const endpoint = new URL(String(url));
          assert.equal(endpoint.hostname, 'generativelanguage.googleapis.com');
          assert.equal(endpoint.pathname, `/v1beta/models/gemini-3.5-flash-lite:${streaming ? 'streamGenerateContent' : 'generateContent'}`);
          const parts = turns[requests.length];
          assert.ok(parts, 'unexpected additional Gemini request');
          requests.push((JSON.parse(String(init?.body)) as { contents: Content[] }).contents);

          if (!streaming) {
            return Response.json({ candidates: [{ index: 0, content: { role: 'model', parts } }] });
          }
          const frames = parts.map((part) => ({
            candidates: [{ index: 0, content: { role: 'model', parts: [part] } }],
          }));
          return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''));
        };

        let reply = '';
        if (streaming) {
          const chunks: string[] = [];
          for await (const event of service.runAgenticLoopStream('test', [userTurn], ISLAMIC_TOOLS)) {
            if (event.type === 'chunk') chunks.push(event.text);
          }
          assert.deepEqual(chunks, ['The evidence ', 'and prayer times are available.']);
          reply = chunks.join('');
        } else {
          reply = (await service.runAgenticLoop('test', [userTurn], ISLAMIC_TOOLS)).text;
        }

        const resultPart = (name: string, id?: string) => ({
          functionResponse: { name, ...(id ? { id } : {}), response: { result: JSON.stringify({ source: name }) } },
        });
        const parallelTurn = [
          { role: 'model', parts: parallelParts },
          { role: 'user', parts: [resultPart('search_quran_by_topic', 'q1'), resultPart('search_hadith_by_topic', 'h1')] },
        ];
        assert.deepEqual(requests, [
          [userTurn],
          [userTurn, ...parallelTurn],
          [
            userTurn, ...parallelTurn,
            { role: 'model', parts: prayerParts },
            { role: 'user', parts: [resultPart('get_prayer_times')] },
          ],
        ]);
        assert.deepEqual(toolCalls, [
          { name: 'search_quran_by_topic', args: { keyword: 'patience' } },
          { name: 'search_hadith_by_topic', args: { keyword: 'patience' } },
          { name: 'get_prayer_times', args: { city: 'Dhaka', country: 'Bangladesh' } },
        ]);
        assert.equal(reply, 'The evidence and prayer times are available.');
      } finally {
        globalThis.fetch = originalFetch;
        GoogleGenerativeAI.prototype.getGenerativeModel = previousModelFactory;
      }
    });

    await test(`${streaming ? 'stream' : 'chat'} agent blocks undeclared and unauthorized tool calls`, async () => {
      calls.length = 0;
      let iteration = 0;
      const responses: unknown[] = [];
      const makeResponse = () => iteration++ === 0
        ? { candidates: [{ content: { parts: [
            { functionCall: { name: 'get_quran_recitation', args: { surahNumber: '1' } } },
            { functionCall: { name: 'undeclared_tool', args: {} } },
          ] } }], text: () => '' }
        : { candidates: [{ content: { parts: [{ text: 'Please clarify your request.' }] } }], text: () => 'Please clarify your request.' };
      installModel({
        generateContent: async (body: unknown) => { responses.push(body); return { response: makeResponse() }; },
        generateContentStream: async (body: unknown) => {
          responses.push(body);
          const response = makeResponse();
          return { response: Promise.resolve(response), stream: (async function* () { yield response; })() };
        },
      });
      const history: GeminiMessage[] = [{ role: 'user', parts: [{ text: 'Show Al-Fatihah' }] }];
      if (streaming) {
        for await (const event of gemini.runAgenticLoopStream('test', history, ISLAMIC_TOOLS, context(request('Al-Fatihah')))) {
          assert.notEqual(event.type, 'media');
        }
      } else {
        const result = await gemini.runAgenticLoop('test', history, ISLAMIC_TOOLS, context(request('Al-Fatihah')));
        assert.equal(result.media, undefined);
      }
      assert.deepEqual(calls, []);
      assert.match(JSON.stringify(responses), /Tool is not allowed for this turn/);
    });
  }

  for (const streaming of [false, true]) {
    await test(`${streaming ? 'stream' : 'chat'} general topic rejects stale audio cache; utility tools remain available`, async () => {
      const originalSearch = rag.searchSimilar;
      const originalSave = rag.saveToCache;
      const originalClassify = gemini.classifyIntent;
      const originalEmbed = gemini.generateEmbedding;
      const originalLoop = gemini.runAgenticLoop;
      const originalStream = gemini.runAgenticLoopStream;
      try {
        rag.searchSimilar = async () => ({ answer: 'Wrong cached audio', similarity: 1, question: 'old', media: {
          type: 'quran_recitation', audioUrl: 'wrong.mp3',
        } });
        rag.saveToCache = async () => undefined;
        gemini.generateEmbedding = async () => [0];
        gemini.classifyIntent = async () => ({ intent: 'general', language: 'en', quranRequest: null });
        const checkTools = (tools: GeminiTool[], executionContext?: ToolExecutionContext) => {
          assert.ok(!tools.some((tool) => tool.name === 'get_quran_recitation'));
          for (const name of ['search_quran_by_topic', 'search_hadith_by_topic', 'get_prayer_times', 'get_hijri_calendar']) {
            assert.ok(tools.some((tool) => tool.name === name));
          }
          assert.equal(executionContext?.quran, null);
        };
        gemini.runAgenticLoop = async (_prompt, _history, tools, executionContext) => {
          checkTools(tools, executionContext); return { text: 'Fresh topic answer' };
        };
        gemini.runAgenticLoopStream = async function* (_prompt, _history, tools, executionContext) {
          checkTools(tools, executionContext); yield { type: 'chunk', text: 'Fresh topic answer' };
        };
        let reply = '';
        if (streaming) {
          for await (const event of chat.chatStream(`general-${passed}`, 'Show verses about Allah')) {
            assert.notEqual(event.type, 'media');
            if (event.type === 'chunk') reply += event.text;
          }
        } else reply = (await chat.chat(`general-${passed}`, 'Show verses about Allah')).reply;
        assert.equal(reply, 'Fresh topic answer');
      } finally {
        rag.searchSimilar = originalSearch; rag.saveToCache = originalSave;
        gemini.classifyIntent = originalClassify; gemini.generateEmbedding = originalEmbed;
        gemini.runAgenticLoop = originalLoop; gemini.runAgenticLoopStream = originalStream;
      }
    });
  }
  for (const streaming of [false, true]) {
    for (const mode of ['text', 'audio'] as const) {
      await test(`${streaming ? 'stream' : 'chat'} explanation preserves validated passage and ${mode} permission`, async () => {
        calls.length = 0;
        databaseCalls.length = 0;
        let iteration = 0;
        const extracted = { ...request('Al-Fatihah', mode, 1, 1), needsExplanation: true };
        const next = () => iteration++ === 0
          ? { candidates: [{ content: { parts: [
              { functionCall: { name: 'get_quran_passage', args: { surahNumber: '2' } } },
              ...(mode === 'audio' ? [{ functionCall: { name: 'get_quran_recitation', args: { surahNumber: '2' } } }] : []),
            ] } }], text: () => '' }
          : { candidates: [{ content: { parts: [{ text: 'Explanation from the stored passage.' }] } }], text: () => 'Explanation from the stored passage.' };
        installModel({
          generateContent: async (input: unknown) => ({
            response: typeof input === 'string'
              ? { text: () => JSON.stringify({ intent: 'general', language: 'en', quranRequest: extracted }) }
              : next(),
          }),
          generateContentStream: async () => {
            const response = next();
            return { response: Promise.resolve(response), stream: (async function* () { yield response; })() };
          },
        });
        let media: ChatMedia | undefined;
        if (streaming) {
          for await (const event of chat.chatStream(`explanation-${passed}`, `${mode === 'audio' ? 'Recite and explain' : 'Explain'} Al-Fatihah ayah 1`)) {
            assert.notEqual(event.type, 'error');
            if (event.type === 'media') media = event.media;
          }
        } else {
          media = (await chat.chat(`explanation-${passed}`, `${mode === 'audio' ? 'Recite and explain' : 'Explain'} Al-Fatihah ayah 1`)).media;
        }
        assert.equal(media?.type === 'quran_recitation', mode === 'audio');
        assert.deepEqual(databaseCalls.map(({ number, start, end }) => [number, start, end]), [[1, 1, 1]]);
        assert.equal(calls.includes('get_quran_recitation'), mode === 'audio');
      });
    }
  }

  await test('prayer-time and Hijri dispatch retain their existing behavior', async () => {
    const original = axios.get;
    try {
      axios.get = (async (url: string) => {
        if (url.includes('/timingsByCity')) return { data: { data: { timings: { Fajr: '05:00' } } } };
        return { data: { data: { hijri: { year: '1448' }, gregorian: { year: '2026' } } } };
      }) as typeof axios.get;
      assert.deepEqual(await execute('get_prayer_times', { city: 'Dhaka', country: 'Bangladesh' }), { Fajr: '05:00' });
      const calendar = await execute('get_hijri_calendar', {});
      assert.ok('eidDates' in calendar);
      assert.ok('today' in calendar);
    } finally { axios.get = original; }
  });

  await test('classifier schema requires both range endpoints', async () => {
    GoogleGenerativeAI.prototype.getGenerativeModel = (options) => {
      const schema = options.generationConfig?.responseSchema as unknown as {
        properties: { quranRequest: { properties: { ayahs: { required: string[] } } } };
      };
      assert.ok(schema.properties.quranRequest.properties.ayahs.required.includes('start'));
      assert.ok(schema.properties.quranRequest.properties.ayahs.required.includes('end'));
      return { generateContent: async () => ({ response: { text: () => JSON.stringify({
        intent: 'quran_text', language: 'en', quranRequest: request('Allah'),
      }) } }) } as unknown as ReturnType<typeof originalModelFactory>;
    };
    const analysis = await gemini.classifyIntent('Display the first 7 Ayats of Allah');
    assert.equal(analysis.intent, 'quran_text');
  });

  console.log(`\nAll ${passed} deterministic Quran routing tests passed.`);
}

main().catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => { GoogleGenerativeAI.prototype.getGenerativeModel = originalModelFactory; });

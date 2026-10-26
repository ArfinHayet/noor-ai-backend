/**
 * Quran Surah Metadata Seeder
 *
 * Generates Gemini embeddings for canonical English + Bangla surah names and stores
 * them in quran_surahs for semantic recitation lookup.
 *
 * Run:
 *   npx ts-node -r tsconfig-paths/register src/scripts/seed-quran-surahs.ts
 */

import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { ConfigService } from '@nestjs/config';
import { AppModule } from '../app.module';
import { RagService, QuranSurahRaw } from '../rag/rag.service';
import { QURAN_SURAHS } from '../mcp/quran-catalog';
import { GeminiKeyService } from '../rag/services/gemini-key.service';

const logger = new Logger('SeedQuranSurahs');
const INTER_REQUEST_MS = 1200;
const MAX_RETRIES = 6;



function buildEmbeddingText(surah: QuranSurahRaw): string {
  return `${surah.name_en} | ${surah.name_bn} | Surah ${surah.surah_number} | সূরা ${surah.surah_number}`;
}

function isRateLimitError(err: unknown): boolean {
  const msg = ((err as Error).message ?? '').toLowerCase();
  return msg.includes('429') || msg.includes('quota') || msg.includes('too many requests');
}

async function embedWithRotation(
  keyService: GeminiKeyService,
  fallbackApiKey: string | undefined,
  modelName: string,
  text: string,
): Promise<number[]> {
  const tried = new Set<string>();

  while (true) {
    let keyData;
    try {
      keyData = await keyService.getNextKey();
    } catch (err) {
      logger.warn(`Unable to read a DB Gemini key, using fallback key if available: ${(err as Error).message}`);
      break;
    }

    if (!keyData || tried.has(keyData.id)) break;
    tried.add(keyData.id);

    try {
      const result = await new GoogleGenerativeAI(keyData.apiKey)
        .getGenerativeModel({ model: modelName })
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .embedContent({ content: { parts: [{ text }], role: 'user' }, outputDimensionality: 768 } as any);
      return result.embedding.values;
    } catch (err) {
      if (isRateLimitError(err)) {
        logger.warn(`DB key ${keyData.id.slice(0, 8)}... rate-limited, rotating to next key...`);
        await keyService.markRateLimited(keyData.id);
        continue;
      }
      throw err;
    }
  }

  if (!fallbackApiKey) {
    throw new Error('No Gemini API keys available');
  }

  logger.warn('All DB keys exhausted, falling back to .env GEMINI_API_KEY with backoff...');
  const fallbackModel = new GoogleGenerativeAI(fallbackApiKey).getGenerativeModel({ model: modelName });
  let delay = 10_000;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await fallbackModel.embedContent({ content: { parts: [{ text }], role: 'user' }, outputDimensionality: 768 } as any);
      return result.embedding.values;
    } catch (err) {
      if (isRateLimitError(err) && attempt < MAX_RETRIES) {
        logger.warn(`Fallback key rate-limited, waiting ${delay / 1000}s (retry ${attempt + 1}/${MAX_RETRIES})...`);
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 120_000);
        continue;
      }
      throw err;
    }
  }

  throw new Error('Max retries exceeded on fallback key');
}

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });

  const ragService = app.get(RagService);
  const configService = app.get(ConfigService);
  const keyService = app.get(GeminiKeyService);
  const fallbackApiKey = configService.get<string>('gemini.apiKey');
  const modelName =
    configService.get<string>('gemini.embeddingModel') ?? 'gemini-embedding-001';

  const seededNumbers = await ragService.getSeededSurahNumbers();
  const pending = QURAN_SURAHS.filter((surah) => !seededNumbers.has(surah.surah_number));

  logger.log(
    `Already seeded: ${seededNumbers.size} | Remaining: ${pending.length} | Total: ${QURAN_SURAHS.length}`,
  );

  if (pending.length === 0) {
    logger.log('All surahs already seeded. Nothing to do.');
    await app.close();
    process.exit(0);
  }

  let success = 0;
  let skipped = 0;

  for (let i = 0; i < pending.length; i++) {
    const surah = pending[i];

    try {
      const embedding = await embedWithRotation(
        keyService,
        fallbackApiKey,
        modelName,
        buildEmbeddingText(surah),
      );
      await ragService.saveQuranSurah(surah, embedding);
      success += 1;
      logger.log(`Seeded Surah ${surah.surah_number}: ${surah.name_en}`);
    } catch (err) {
      skipped += 1;
      logger.warn(`Skipping Surah ${surah.surah_number}: ${(err as Error).message}`);
    }

    if (i < pending.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, INTER_REQUEST_MS));
    }
  }

  logger.log(`Done. Seeded=${success}, skipped=${skipped}`);
  await app.close();
  process.exit(0);
}

main().catch((err) => {
  logger.error(err);
  process.exit(1);
});

import { loadKhutbahConfig } from '../khutbah/khutbah.config';

export default () => ({
  khutbah: loadKhutbahConfig(),
  database: {
    url: process.env.DATABASE_URL,
  },
  privateKey: process.env.PRIVATE_KEY,
  gemini: {
    apiKey: process.env.GEMINI_API_KEY,
    chatModel: 'gemini-3.5-flash-lite',
    ttsModel: process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts',
    embeddingModel: 'gemini-embedding-001',
  },
  hadith: {
    apiKey: process.env.HADITH_API_KEY,
  },
  location: {
    defaultCity: process.env.DEFAULT_CITY ?? '',
    defaultCountry: process.env.DEFAULT_COUNTRY ?? '',
  },
  rag: {
    similarityThreshold: parseFloat(process.env.SIMILARITY_THRESHOLD || '0.85'),
    maxCacheSearch: parseInt(process.env.MAX_CACHE_SEARCH || '500'),
  },
  throttle: {
    ttl: parseInt(process.env.THROTTLE_TTL || '60000'),
    limit: parseInt(process.env.THROTTLE_LIMIT || '20'),
  },
  supabase: {
    url: process.env.SUPABASE_URL ?? '',
    anonKey: process.env.SUPABASE_ANON_KEY ?? '',
    adminEmails: (process.env.SUPABASE_ADMIN_EMAILS ?? '')
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  },
  turnstile: {
    secretKey: process.env.TURNSTILE_SECRET_KEY ?? '',
    passTtlMs: parseInt(process.env.TURNSTILE_PASS_TTL_MS || '86400000'),
  },
});

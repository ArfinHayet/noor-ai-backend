const MAX_TRANSLATION_MINUTES = 30;
export const MAX_SESSION_MS = MAX_TRANSLATION_MINUTES * 60_000;
export const ADMIN_ARCHIVE_NOTICE_VERSION = 1;

function flag(name: string, fallback = false): boolean {
  const value = process.env[name];
  if (value === undefined || value === '') return fallback;
  if (value === 'true' || value === 'false') return value === 'true';
  throw new Error(`${name} must be true or false`);
}

function number(name: string, fallback: number, min: number, max: number, integer = true): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

export function loadKhutbahConfig() {
  const enabled = flag('KHUTBAH_ENABLED');
  const chunkDurationMs = number('KHUTBAH_CHUNK_DURATION_MS', 10_000, 2_000, 20_000);
  const overlapDurationMs = number('KHUTBAH_OVERLAP_DURATION_MS', 2_000, 0, chunkDurationMs - 1_000);
  const wavBytes = 44 + chunkDurationMs * 32;
  const wavLimit = number('KHUTBAH_MAX_WAV_BYTES', 640_044, 64_044, 640_044);
  if (wavLimit < wavBytes) throw new Error('KHUTBAH_MAX_WAV_BYTES must allow a full audio window');
  const model = process.env.KHUTBAH_MODEL?.trim() || 'gemini-3.5-flash-lite';
  if (model !== 'gemini-3.5-flash-lite') throw new Error('KHUTBAH_MODEL must be gemini-3.5-flash-lite');
  const thinkingLevel = (process.env.KHUTBAH_THINKING_LEVEL || 'MINIMAL').toUpperCase();
  if (!['MINIMAL', 'LOW', 'MEDIUM', 'HIGH'].includes(thinkingLevel)) {
    throw new Error('Invalid KHUTBAH_THINKING_LEVEL');
  }
  const quotaSecret = process.env.KHUTBAH_QUOTA_SECRET || '';
  const turnstileHostname = process.env.KHUTBAH_TURNSTILE_HOSTNAME?.trim().toLowerCase() || '';
  if (enabled && (quotaSecret.length < 32 || !turnstileHostname || !process.env.TURNSTILE_SECRET_KEY)) {
    throw new Error('Enabled Khutbah requires TURNSTILE_SECRET_KEY, KHUTBAH_TURNSTILE_HOSTNAME and a 32-character KHUTBAH_QUOTA_SECRET');
  }
  return {
    enabled, model, quotaSecret, turnstileHostname, chunkDurationMs, overlapDurationMs,
    thinkingLevel: thinkingLevel as 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH',
    temperature: number('KHUTBAH_TEMPERATURE', 0.1, 0, 2, false),
    maxSessionMinutes: Math.min(MAX_TRANSLATION_MINUTES, number('KHUTBAH_MAX_SESSION_MINUTES', MAX_TRANSLATION_MINUTES, 1, 45)),
    maxQueueDurationMs: number('KHUTBAH_MAX_QUEUE_DURATION_MS', 120_000, chunkDurationMs, 120_000),
    maxConcurrentRequests: number('KHUTBAH_MAX_CONCURRENT_REQUESTS', 1, 1, 1),
    maxRetries: number('KHUTBAH_MAX_RETRIES', 3, 0, 3),
    requestTimeoutMs: number('KHUTBAH_REQUEST_TIMEOUT_MS', 30_000, 1_000, 30_000),
    dailyMinuteLimit: Math.min(MAX_TRANSLATION_MINUTES, number('KHUTBAH_DAILY_MINUTE_LIMIT', MAX_TRANSLATION_MINUTES, 1, 1_440)),
    globalConcurrency: number('KHUTBAH_GLOBAL_CONCURRENCY', 4, 1, 50),
    dailyAttemptLimit: number('KHUTBAH_DAILY_ATTEMPT_LIMIT', 600, 1, 10_000),
    dailyStartLimit: number('KHUTBAH_DAILY_START_LIMIT', 24, 1, 200),
    maxActivePerIp: number('KHUTBAH_MAX_ACTIVE_PER_IP', 4, 1, 50),
    maxWavBytes: wavBytes,
    silenceDetection: flag('KHUTBAH_SILENCE_DETECTION', true),
    transcriptPersistence: flag('KHUTBAH_TRANSCRIPT_PERSISTENCE'),
    adminArchiveEnabled: flag('KHUTBAH_ADMIN_ARCHIVE_ENABLED'),
    prices: {
      input: number('KHUTBAH_PRICE_INPUT_PER_MILLION', 0.30, 0, 10_000, false),
      cachedInput: number('KHUTBAH_PRICE_CACHED_INPUT_PER_MILLION', 0.03, 0, 10_000, false),
      output: number('KHUTBAH_PRICE_OUTPUT_PER_MILLION', 2.50, 0, 10_000, false),
    },
  };
}

export type KhutbahConfig = ReturnType<typeof loadKhutbahConfig>;
export const SAMPLE_RATE = 16_000;
export const MAX_SEQUENCE = 1024;
export const DRAIN_MS = 300_000;
export const TRANSCRIPT_RETENTION_MS = 86_400_000;

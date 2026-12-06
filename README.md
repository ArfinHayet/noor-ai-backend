# Noor AI — Islamic Chatbot

![Noor AI preview](https://raw.githubusercontent.com/ArfinHayet/noor-ai-frontend/main/public/favicon-social.png)

Noor AI is a bilingual Islamic AI assistant built to help Muslims ask questions, explore daily duas, check prayer-time information, and learn from Quran- and Hadith-oriented guidance in English and Bangla.

The app is designed as a focused Islamic knowledge companion: fast to open, mobile-friendly, installable as a PWA, and organized around common daily needs like Salah, duas, reminders, and general Islamic questions.

Noor AI provides educational Islamic information. For personal religious rulings, always consult a qualified scholar, mufti, or local imam.

## Live App

Production URL: https://www.noorai.online

## Features

- AI Islamic chat: Ask questions about Quran, Hadith, Salah, Ramadan, Zakat, duas, Islamic manners, and daily practice.
- Streaming responses: Assistant answers stream into the chat interface for a faster, more natural experience.
- Markdown rendering: AI responses support structured Markdown with headings, lists, quotes, tables, and code-style formatting.
- English and Bangla support: Switch the UI language between English and Bangla.
- Daily duas: Browse and search duas by category, with Arabic text, transliteration, source, and English/Bangla meanings.
- Prayer times: View daily prayer-time information with a live clock, countdown, and madhab selector.
- Responsive app shell: Desktop sidebar, mobile drawer, mobile header, and centered chat layout.
- Dark mode: Theme support with persisted user preference.
- PWA-ready: Includes manifest and service worker registration.
- SEO-friendly public files: Includes sitemap, robots.txt, and llms.txt for crawlers and AI agents.

---

## Backend

### Islamic Chatbot — NestJS Backend

Islamic Q&A chatbot REST API. Powered by Google Gemini 1.5 Flash with tool-augmented Quran/Hadith lookups, pgvector RAG caching, and `@nestjs/throttler` rate limiting. No authentication required.

---

## Prerequisites

- Node.js 18+
- PostgreSQL with pgvector extension (or Supabase — has pgvector built-in)
- Google AI Studio account (for Gemini API key)
- HadithAPI.com account (free tier)

---

## Setup

```bash
git clone <repo>
cd islamic-chatbot
npm install
cp .env.example .env
# Fill in .env values (see API Keys section)
npm run start:dev
```

---

## API Keys

| Key | Where to get |
|-----|-------------|
| `GEMINI_API_KEY` | https://aistudio.google.com → Get API key |
| `HADITH_API_KEY` | https://hadithapi.com → Register → API Key |
| `DATABASE_URL` | Supabase → Project Settings → Database → Connection string (URI mode) |

---

## Enable pgvector on Supabase

Supabase → Project → Database → Extensions → search "vector" → Enable

The `islamic_cache` table and `ivfflat` index are created automatically on startup by `RagService.onModuleInit()`.

---

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/v1/chat` | Send a message, get an Islamic Q&A response |
| `GET` | `/api/v1/chat/health` | Health check |

---

## Example Request

```bash
curl -X POST http://localhost:3000/api/v1/chat \
  -H "Content-Type: application/json" \
  -d '{ "message": "What does the Quran say about patience?", "userId": "user-123" }'
```

Example response:

```json
{
  "success": true,
  "data": {
    "reply": "Surah Al-Baqarah (2:153): O you who have believed, seek help through patience and prayer. Indeed, Allah is with the patient.",
    "source": "model",
    "similarity": null
  },
  "timestamp": "2024-01-01T00:00:00.000Z"
}
```

Cached response (subsequent identical/similar question):

```json
{
  "success": true,
  "data": {
    "reply": "...",
    "source": "cache",
    "similarity": 0.97
  },
  "timestamp": "2024-01-01T00:00:00.000Z"
}
```

---

## Rate Limiting

- 20 requests per 60 seconds per IP (configurable via `THROTTLE_LIMIT` / `THROTTLE_TTL`)
- Exceeding the limit returns HTTP 429:

```json
{
  "success": false,
  "error": "ThrottlerException: Too Many Requests",
  "statusCode": 429,
  "timestamp": "2024-01-01T00:00:00.000Z"
}
```

---

## Architecture

```
POST /api/v1/chat
   │
   ▼
ChatService
   ├── GeminiService.generateEmbedding()   → text-embedding-004
   ├── RagService.searchSimilar()           → pgvector cosine similarity
   │     └── Cache hit → return immediately
   │
   └── Cache miss:
         GeminiService.runAgenticLoop()     → gemini-1.5-flash
               ├── Tool call: search_quran_by_topic  → alquran.cloud API
               ├── Tool call: search_hadith_by_topic → hadithapi.com API
               └── Tool call: get_prayer_times       → aladhan.com API
         RagService.saveToCache()           → pgvector INSERT (non-blocking)
```

---

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `DATABASE_URL` | — | Supabase PostgreSQL connection URI |
| `GEMINI_API_KEY` | — | Google AI Studio API key |
| `HADITH_API_KEY` | — | HadithAPI.com API key |
| `SIMILARITY_THRESHOLD` | `0.85` | Minimum cosine similarity for cache hits |
| `MAX_CACHE_SEARCH` | `500` | Max rows to scan during similarity search |
| `THROTTLE_TTL` | `60000` | Rate limit window in milliseconds |
| `THROTTLE_LIMIT` | `20` | Max requests per window per IP |
| `PORT` | `3000` | Server port |

## Quran passage requests

Exact passage requests use a canonical catalog of 114 surahs and curated aliases. Unknown names and unsupported spellings receive clarification; they are never replaced through semantic similarity search.

- `Display Al-Fatihah 1–7` returns the exact Arabic verses and stored translation.
- `Recite Al-Fatihah 1–7` returns recitation audio.
- `Show and play Al-Fatihah 1–7` returns both.
- `Display the first 7 Ayats of Allah` asks for a valid surah, without audio.

Passage requests bypass the semantic answer cache. Audio requires a validated passage and explicit playback authorization from the current turn. No database migration or frontend change is needed.

Run offline regression checks with `npm run test:quran-routing` and compile with `npm run build`. Run `npm run test:quran-recitation` for live Gemini and database smoke checks through both chat paths. The live runner uses the local `GEMINI_API_KEY`, disables cache writes and key-status updates, and reads existing Quran data. To select cases, set `QURAN_SMOKE_FILTER` to a regular expression matching case names.

## NoorAI Live — Khutbah Translator

NoorAI Live transcribes spoken Arabic and translates it into Bengali, English,
or Urdu. The NestJS module shares the existing Gemini SDK, key selection, and
Postgres connection. Gemini 3.5 Flash-Lite translates each audio window. The
backend verifies the selected language locally and retries unverified output
before showing a gap. Verified Quran or Hadith reference enrichment can build on the stable
IDs and timings of finalized subtitles in a separate processing step.

Language identification uses the bundled fastText `lid.176.ftz` model by
Joulin et al., licensed under CC BY-SA 3.0. [fastText model documentation](https://fasttext.cc/docs/en/language-identification.html)

### Local setup and staging

1. Use a local or approved staging Postgres database. For the full backend,
   provision the existing pgvector extension and the RAG data needed for chat.
   Set `DATABASE_URL` for that instance and keep the existing Gemini configuration.
2. Run `npm run migration:run`. This creates the private `khutbah` schema, sessions,
   IP quota records, chunk leases and replay records, and the cleanup function.
   Keep this schema out of the Supabase Data API. Give the backend database role
   access to the schema and tables if the migration role is different.
3. Configure the existing Cloudflare Turnstile key pair and
   `KHUTBAH_TURNSTILE_HOSTNAME` for the actual frontend hostname, including
   `localhost` for local work. Generate `KHUTBAH_QUOTA_SECRET` with
   `openssl rand -hex 32` and keep it on the server. Set `KHUTBAH_ENABLED=true`
   and start with `npm run start:dev`.
4. On staging, install or enable Supabase Cron before applying the migration if
   available. If it was enabled later, schedule the already-migrated cleanup:

   ```sql
   SELECT cron.schedule('noorai-khutbah-purge', '*/5 * * * *', 'SELECT khutbah.purge()');
   ```

   Check the job's successful runs before enabling the feature. For a local
   Postgres instance without pg_cron, run `SELECT khutbah.purge();` manually.
5. Verify trusted client IP resolution on the Vercel ingress, an execution budget
   above the configured Gemini timeout, allowed Turnstile hostnames, and the
   data-use terms of the existing Google API project before enabling the frontend.

Defaults are a 10-second window with two seconds of overlap, one request at a time
per session, a 30-second provider timeout, and three retries. Capture is capped
at 30 minutes per session with a five-minute drain. New sessions are shortened
to the remaining allowance when it is below the session cap.

There is also a 30-minute translation allowance per UTC day. The service
checks separate allowances for the browser token and for the network. The
browser saves a random token in `localStorage`, and the database stores only
its keyed hash. Audio and gaps debit time in the session timeline while
retries and overlapped samples do not debit the same time twice. The bearer
capability and browser allowance persist across a network switch. The
starting network and any current network used for uploads share enforcement
of the session's allowance. See `.env.example` for other bounds and pricing.

### HTTP interface

All paths are under `/api/v1/khutbah`. Session calls use
`Authorization: Bearer <base64url-encoded 32 random bytes>`. Responses follow
the standard `data` envelope, set `Cache-Control: no-store`, and use stable safe
error messages on failures. Transient lease collisions and rate limits can
include `Retry-After`.

| Method and path | Request | Returns |
| --- | --- | --- |
| `GET /config` | None | Capture limits, transcript-retention availability, and `targetLanguageCodes` |
| `POST /sessions` | `sessionId` UUID v4, `refToken` (base64url-encoded 32 random bytes), `sourceLanguage: "ar"`, `targetLanguage: "bn"\|"en"\|"ur"`, `captchaToken`, optional `retainTranscript` | Session status, start and expiry, audio config |
| `POST /sessions/:id/chunks` | Multipart `audio`, `sequence`, `startTimeMs`, `endTimeMs`, `overlapDurationMs`, optional `queueDelayMs` and `retryCount` | Subtitle additions and revisions, token counts when provided, inference duration |
| `POST /sessions/:id/gaps` | `firstSequence`, `lastSequence`, `startTimeMs`, `endTimeMs`, and `reason` | A skipped range or the previously committed result for an upload whose response was lost |
| `GET /sessions/:id` | Optional `?afterSequence=0` for opted-in replay | Status and usage, plus up to 25 replay records when requested and available |
| `POST /sessions/:id/end` | `mode: "drain"\|"cancel"` | Terminal session status, usage, and any unresolved provisional subtitle ID |

To add a translation language, register its locale in the frontend's shared
`TARGET_LANGUAGES` and add its code to `KHUTBAH_TARGET_LANGUAGE_CODES` after
verifying the detector against representative speech in that language.

### Khutba admin history

The existing Supabase admin allowlist protects both `POST /api/v1/admin/khutbah/sessions/search`
and `GET /api/v1/admin/khutbah/sessions/:sessionId/transcript?afterSequence=0`.
Search accepts `ipAddress`, `khutbaRefId`, `sessionId`, `status`, and an optional
cursor in its JSON body. The admin list covers the last 30 days and labels
pre-archive sessions whose IP or transcript is unavailable.

Apply the archive migration with `npm run migration:run`, then deploy both apps
before enabling `KHUTBAH_ADMIN_ARCHIVE_ENABLED=true`. Verify the public page
shows the localized archive notice. When enabled, `/config` advertises
`adminArchiveNoticeVersion: 1`, and starting a session requires that version in
the request. Admin archives keep text for 24 hours after the session ends or
expires. The existing purge job clears expired text and removes session metadata,
including starting IP addresses, after 30 days. The listener's personal replay
option still requires separate opt-in.

Upload a canonical 44-byte RIFF/WAVE header followed by little-endian mono PCM16
at 16 kHz. The default maximum audio part is 320,044 bytes. Sequences start at
one. Gap reasons are `silence`, `interrupted`, `queue_overflow`, and
`upload_failed`. The browser displays missing audio and omits the silence marker.

A retry with identical audio and metadata can replay the stored result during
an active session. A concurrent, active claim cannot run Gemini a second time.
When the backend detects a disconnected upload, it aborts its pending Gemini
request and releases the claim so the same audio can be retried within the
session's limits.
A provider request that finishes after its claim is lost can still incur a
charge. Estimated costs use provider metadata and the configured per-million
rates. Treat usage with missing metadata as partial.

Audio stays in memory on NoorAI's server. With transcript retention off, text in
the database supports only live continuity and active-session replay, then is
cleared at finalization or by the expiry job. Optional retention requires both
`KHUTBAH_TRANSCRIPT_PERSISTENCE=true` and explicit browser opt-in. Retained text
expires after 24 hours. Usage and session records expire after 30 days.

### Verification

```bash
npm run test:khutbah
KHUTBAH_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/khutbah_test npm run test:khutbah:integration
npm run test:quran-routing
npm run build
```

Create an empty local database named `khutbah_test` for the integration suite.
The suite uses real Nest HTTP routes and Postgres transactions with mocked
Turnstile and Gemini. It cleans up its schema. For browser QA, the same fixture
can run with `npm run test:khutbah:integration -- --serve`. It listens on
`127.0.0.1:3148`, permits a frontend on port 3147, and accepts the test token
`fixture`. Stop it with Ctrl-C. Use authorized recordings when evaluating the
actual Gemini project.

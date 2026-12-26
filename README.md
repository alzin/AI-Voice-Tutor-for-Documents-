# AI Sensei

An AI voice tutor for documents. A learner uploads a PDF, picks a few pages, and a tutor teaches those pages out loud, one point at a time, answering questions by voice or text and citing the passage it is talking about.

Production: <https://ai.nipporia.com> · Test: <https://ai-voice-tutor-for-documents.vercel.app>

This repository is the single source for all three services and for both environments.

## Contents

- [How it works](#how-it-works)
- [Repository layout](#repository-layout)
- [Architecture](#architecture)
- [Page extraction in detail](#page-extraction-in-detail)
- [Environments and deployment](#environments-and-deployment)
- [Cost controls](#cost-controls)
- [Run it locally](#run-it-locally)
- [Configuration](#configuration)
- [Tests](#tests)
- [Operations](#operations)
- [Known limitations](#known-limitations)

## How it works

1. **Sign in** with Google.
2. **Upload a PDF.** The browser sends the file straight to S3 through a presigned URL; the backend only registers it.
3. **Pages are read in the background.** Every page goes through OCR, so scanned books work as well as digital PDFs. Progress streams to the browser page by page.
4. **Start a lesson** on up to 5 pages. The tutor teaches from the text of those pages only.
5. **Talk or type.** Speech is detected in the browser, transcribed, answered by the tutor model, and spoken back sentence by sentence while the text streams in. Each reply can point at the passage it refers to in the PDF viewer.

The interface is available in English, Japanese, Arabic and German.

## Repository layout

| Folder | What it is | Stack |
|---|---|---|
| [`front-end/`](front-end) | Single-page app: library, PDF viewer, lesson workspace, voice | React 19, Vite, Zustand, Tailwind, pdf.js, `@ricky0123/vad-web` |
| [`back-end/`](back-end) | REST and streaming API, auth, lesson logic, extraction orchestration | Node 22, Express, TypeORM, PostgreSQL, OpenAI SDK |
| [`ocr-service/`](ocr-service) | Stateless OCR over HTTP: renders PDF pages and reads them | Python 3.13, PaddleOCR (PP-OCRv5 mobile), PP-DocLayout-S, pypdfium2 |
| [`deploy/`](deploy) | Cloud Build definitions, one per service | Cloud Build, Cloud Run |

The backend follows a layered layout: `domain/` (entities, pure logic, interfaces), `application/` (use cases and services), `infrastructure/` (HTTP, database, OpenAI, S3, queue), wired together in [`back-end/src/container.ts`](back-end/src/container.ts).

## Architecture

```mermaid
flowchart LR
    B[Browser<br/>React SPA]

    subgraph GCP[Google Cloud]
        API[back-end<br/>Cloud Run]
        Q[Cloud Tasks<br/>ocr-extraction]
        OCR[ocr-service<br/>Cloud Run]
    end

    PG[(PostgreSQL)]
    S3[(AWS S3<br/>PDF files)]
    OAI[OpenAI<br/>tutor, speech-to-text,<br/>text-to-speech]

    B -- "REST + SSE, cookie auth" --> API
    B -- "PUT / GET PDF<br/>presigned URL" --> S3
    API -- "enqueue job" --> Q
    Q -- "POST /internal/extraction/run" --> API
    API -- "POST /extract-pages<br/>presigned URL + token" --> OCR
    OCR -- "HTTP Range reads" --> S3
    API --> PG
    API --> OAI
```

### What each part owns

- **Browser.** Uploads and downloads PDFs directly from S3. Renders pages with pdf.js. Detects speech locally (voice activity detection runs in the browser through ONNX Runtime) and only sends audio once the learner has finished a sentence.
- **Backend.** Google OAuth with JWT access and refresh cookies. Stores users, documents and per-user AI cost in PostgreSQL. Orchestrates page extraction, builds the tutor prompt from the selected pages, streams the reply as server-sent events, and tracks cost per request.
- **OCR service.** Has no state and no credentials. It receives a short-lived presigned URL, fetches only the byte ranges of the PDF it needs, renders the requested pages at 150 dpi, runs detection, recognition and layout analysis, and returns ordered text.
- **PostgreSQL.** Tables `users`, `documents`, `user_ai_costs`, plus `extraction_state`, which holds the extracted page text and the extraction lease for each document. `extraction_state` is created automatically on first use.
- **S3.** Holds the PDF files only.

### API surface

| Route | Purpose |
|---|---|
| `GET /api/auth/google`, `/google/callback`, `POST /api/auth/refresh`, `/logout`, `GET /api/auth/me` | Sign-in and session |
| `POST /api/documents/upload-url`, `POST /api/documents/register` | Two-step upload through S3 |
| `GET /api/documents`, `GET` / `DELETE /api/documents/:id` | Library |
| `GET /api/documents/:id/pages/extract-stream` | Extraction progress (SSE) |
| `POST /api/documents/:id/pages/prepare`, `POST /api/documents/session/end` | Lesson start and end |
| `POST /api/chat` | Tutor reply: text deltas, citation, and audio chunks (SSE) |
| `POST /api/transcribe` | Speech to text |
| `POST /internal/extraction/run` | Extraction job, called by Cloud Tasks with a worker token |

## Page extraction in detail

Extraction is the expensive part of the system, so it is built to be bounded.

1. Registering an upload enqueues one job on Cloud Tasks (or runs it in-process when no queue is configured).
2. The job takes a **lease** on the document in `extraction_state`. A second job for the same document sees the lease and exits with 200, so Cloud Tasks does not retry it.
3. The job sends pages to the OCR service, one page per request, with `PAGE_EXTRACTION_CONCURRENCY` requests in flight.
4. Results are buffered and written to `extraction_state` in batches. The browser follows progress over SSE.
5. A job stops after `EXTRACTION_JOB_BUDGET_MS` and enqueues a continuation for the remaining pages, which keeps each run under the Cloud Run request timeout.

### Failure handling

A failing OCR service must never turn into a storm of requests. Every loop has a limit:

| Layer | Limit |
|---|---|
| HTTP retry to OCR | Only on 429 (no free instance), at most 3 attempts |
| Attempts per page | `MAX_PAGE_EXTRACTION_ATTEMPTS` (default 5) |
| Circuit breaker | After `PAGE_EXTRACTION_BREAKER_FAILURES` (default 8) failures in a row, the remaining pages are marked exhausted |
| Cloud Tasks | 3 attempts per task |
| Watcher re-queue | At most 3 times per stream |
| Browser reconnect | Stops after 8 reconnects with no new page |

### Why the OCR service reads by range

PDFium only needs the cross-reference table and the objects of the pages it renders. The service exposes the remote file to PDFium as a seekable stream backed by HTTP `Range` requests (32 KiB blocks with adaptive read-ahead), so reading one page of a 44 MB file transfers 1 to 2 MB. If the server ignores `Range`, it falls back to one full download. Each request logs how many bytes it fetched.

### Reading order

Text lines are grouped into layout regions (PP-DocLayout-S) and the regions are ordered by position, columns first within each row. When the layout model finds too little on a page, which is common on small scans, a geometry fallback splits the page at the gutter between columns. Short row-aligned cells such as word lists and tables stay row by row.

See [`ocr-service/README.md`](ocr-service/README.md) for the service's endpoints and settings.

## Environments and deployment

| | Test | Production |
|---|---|---|
| Frontend | Vercel, <https://ai-voice-tutor-for-documents.vercel.app> | Cloud Run `ai-sensei-frontend` (europe-west1), <https://ai.nipporia.com> |
| Backend | Cloud Run `ai-sensei-backend-test` (asia-northeast1) | Cloud Run `ai-sensei-backend` (europe-west1), <https://ai-api.nipporia.com> |
| OCR | Cloud Run `ocr-service-test` (asia-northeast1) | Cloud Run `ocr-service` (asia-northeast1) |
| Queue | `ocr-extraction` (asia-northeast1) | `ocr-extraction` (europe-west1) |
| S3 bucket | `ai-sensei-testing` | `ai-sensei-production` |
| Deploys from | branch `main` | branch `production` |

All Google Cloud resources live in one project.

### Release flow

```
feature branch ──PR──▶ main ──────────▶ test environment
                         │
                         └──PR──▶ production ──▶ production environment
```

1. Merge a pull request into `main`. The test backend and test OCR service are rebuilt when their folders change, and Vercel rebuilds the test frontend.
2. Check the change on the test site.
3. Open a pull request from `main` into `production` and merge it. The production backend, frontend and OCR service are rebuilt when their folders change.

Never commit directly to `production`; it should only ever receive merges from `main`.

### Build definitions

| File | Builds | Trigger watches |
|---|---|---|
| [`deploy/cloudbuild.backend.yaml`](deploy/cloudbuild.backend.yaml) | `back-end/` | `back-end/**` |
| [`deploy/cloudbuild.frontend.yaml`](deploy/cloudbuild.frontend.yaml) | `front-end/` (production only) | `front-end/**` |
| [`deploy/cloudbuild.ocr.yaml`](deploy/cloudbuild.ocr.yaml) | `ocr-service/` | `ocr-service/**` |

Each build pushes an image tagged with the commit and runs `gcloud run services update --image`. That command changes the image only: environment variables, secrets and scaling are configured on the Cloud Run service and survive every deploy. To change a setting, change it on the service, not in this repository.

The frontend image bakes the API address in at build time (`_VITE_API_BASE_URL`), which is why the test and production frontends are separate builds.

## Cost controls

The services are set up to cost nothing while idle.

- **Scale to zero.** Every Cloud Run service has a minimum of 0 instances. The first request after an idle period waits for a cold start (about 10 seconds for the backend, one to two minutes for OCR).
- **The backend shares instances.** It is sized for 1 GiB of memory and up to 80 requests per instance, so a handful of open progress streams no longer start one instance each.
- **Upload compression is bounded.** Registering an upload shrinks the PDF with Ghostscript. The file is streamed to a temporary file and back (never held in memory), one compression runs at a time per instance, and files above `PDF_COMPRESSION_MAX_BYTES` (60 MB by default) are stored as uploaded. On Cloud Run temporary files count as memory: a 45 MB PDF peaks at about 460 MB, which is why the backend needs 1 GiB.
- **OCR is capped** at 5 instances, 1 request per instance, 2 vCPU and 4 GiB, with CPU allocated only while a request is being handled.
- **The OCR service is not open.** It requires a shared token (`OCR_AUTH_TOKEN` on the service, `OCR_SERVICE_TOKEN` on the backend) and only fetches from hosts listed in `OCR_ALLOWED_URL_HOSTS`.
- **S3 egress is small** because of range reads, and page text lives in PostgreSQL rather than in S3 objects that would be polled.
- **Budgets with email alerts** exist on both the Google Cloud billing account and the AWS account.

## Run it locally

Requirements: Node 22+, Python 3.12 or 3.13, a PostgreSQL database, an S3 bucket, an OpenAI API key and a Google OAuth client.

```bash
# 1. Backend
cd back-end
cp .env.example .env        # fill in the values
npm install
npm run dev                 # http://localhost:5000

# 2. Frontend
cd front-end
npm install
VITE_API_BASE_URL=http://localhost:5000 npm run dev   # http://localhost:5173

# 3. OCR service
cd ocr-service
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt functions-framework
functions-framework --target ocr --port 8080
```

Point the backend at the local OCR service with `OCR_SERVICE_URL=http://localhost:8080`. Leave `GCP_TASKS_QUEUE` empty and extraction runs inside the backend process, with no Cloud Tasks needed.

The OCR service must be able to reach the PDF through the presigned URL, so the bucket has to be a real one (or an S3-compatible server that supports `Range`).

`npm run dev` at the repository root starts the backend and the frontend together (needs bash). Add `http://localhost:5173` to `CORS_ORIGINS` in `back-end/.env`.

## Configuration

Every setting is documented in [`back-end/.env.example`](back-end/.env.example). The groups:

| Group | Main settings |
|---|---|
| Server | `NODE_ENV`, `PORT`, `CORS_ORIGINS`, `FRONTEND_URL`, `COOKIE_SAME_SITE` |
| Database | `DATABASE_URL`, `DB_SYNCHRONIZE` |
| Storage | `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` |
| OpenAI | `OPENAI_API_KEY`, `OPENAI_TUTOR_MODEL`, `OPENAI_TRANSCRIBE_MODEL`, `OPENAI_SPEECH_MODEL`, `OPENAI_SPEECH_VOICE` |
| Auth | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` |
| OCR client | `OCR_SERVICE_URL`, `OCR_SERVICE_TOKEN`, `OCR_SERVICE_TIMEOUT_MS`, `OCR_SERVICE_MAX_ATTEMPTS` |
| Extraction | `PAGE_EXTRACTION_CONCURRENCY`, `MAX_PAGE_EXTRACTION_ATTEMPTS`, `PAGE_EXTRACTION_BREAKER_FAILURES`, `EXTRACTION_JOB_BUDGET_MS` |
| Queue | `GCP_PROJECT_ID`, `GCP_TASKS_LOCATION`, `GCP_TASKS_QUEUE`, `EXTRACTION_WORKER_URL`, `EXTRACTION_WORKER_TOKEN` |

Two settings differ between environments for a reason:

- **`COOKIE_SAME_SITE`** is `lax` in production, where the site and the API share a domain. The test environment needs `none`, because its frontend (`vercel.app`) and API (`run.app`) are on different sites.
- **`OCR_SERVICE_TIMEOUT_MS`** must stay below the OCR service's Cloud Run request timeout, so that the service, not the client, decides a page has failed.

The frontend has one build-time setting, `VITE_API_BASE_URL`.

No secret belongs in this repository. It is public.

## Tests

```bash
cd back-end  && npm run typecheck && npm test      # retry limits, circuit breaker, Postgres state store
cd front-end && npm run typecheck && npm run lint
cd ocr-service && python -m unittest discover tests  # column and reading-order fallback
```

The backend tests need no external services: the Postgres store runs against PGlite, an in-process PostgreSQL.

## Operations

**Stop extraction immediately** (for example if costs look wrong):

```bash
gcloud tasks queues pause ocr-extraction --location europe-west1
```

**Roll a service back** to an earlier revision:

```bash
gcloud run revisions list --service ai-sensei-backend --region europe-west1
gcloud run services update-traffic ai-sensei-backend --region europe-west1 --to-revisions REVISION=100
```

**Read what one extraction did.** The backend logs every job with the document id; the OCR service logs one line per request with the pages, the duration and the bytes fetched from S3.

**Rotate the OCR token.** Set a new value as `OCR_AUTH_TOKEN` on the OCR service and as `OCR_SERVICE_TOKEN` on the backend. Update the backend first if you want no failed requests in between; the old backend value is rejected as soon as the OCR service changes.

## Known limitations

- **Small scans lose detail.** Pages are rendered at 150 dpi; on small-format scans, kanji with furigana are often dropped.
- **Complex layouts.** Two tables side by side and pages mixing graphics with text can still be read row by row.
- **Extraction speed.** A 135-page scan takes about 15 minutes. When the job budget runs out, up to 5 in-flight pages are processed again by the next job.
- **Arabic OCR** downloads its model the first time a new OCR instance needs it, which slows that first document.
- **Cold starts.** Scaling to zero keeps idle cost at nothing but makes the first request slow.

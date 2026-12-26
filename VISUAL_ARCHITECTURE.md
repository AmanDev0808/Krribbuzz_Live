# Krikbuzz Live — Visual System Architecture

> Rendered SVG block-and-arrow architecture diagrams generated strictly from the implemented source code in `frontend/src/` and `backend/src/`. See [ARCHITECTURE.md](./ARCHITECTURE.md) for the companion Mermaid documentation.

---

## 1. Complete End-to-End System Architecture

![Complete End-to-End System Architecture](./docs/architecture/01-system-architecture.svg)

Shows the full request and event flow from the React + Vite SPA through the Express 5 middleware/route/controller/service layers into MongoDB, Redis (Pub/Sub and Lua rate limiting), the WebSocket Hub (`/ws`), the background AI job worker, the leader-elected simulator, and the Gemini AI provider.

---

## 2. Detailed Frontend Architecture

![Detailed Frontend Architecture](./docs/architecture/02-frontend-architecture.svg)

Illustrates bootstrap (`main.jsx` → `App.jsx` → `AuthContext` → `app/router.jsx` → `ProtectedRoute` → `AppShell`), all pages (`/`, `/login`, `/signup`, `/match/:matchId`, `/profile`, `/admin`), the Match Centre components, custom state hooks, and both REST (`client.js`, `authApi.js`, `matchApi.js`) and WebSocket (`useMatchSocket.js`) clients.

---

## 3. Detailed Backend Architecture

![Detailed Backend Architecture](./docs/architecture/03-backend-architecture.svg)

Traces server bootstrap (`config/env.js` → `connectDB()` → `connectRedis()` → HTTP + WebSocket → background runners), the Express middleware chain (`helmet` → `cors` → `express.json(16kb)` → `authenticate` → `authorizeRoles` → `validate` → `errorHandler`), controllers, domain services, and infrastructure dependencies.

---

## 4. Match Lifecycle Architecture

![Match Lifecycle Architecture](./docs/architecture/04-match-lifecycle.svg)

Maps a delivery from admin match creation through manual scoring (`POST /api/matches/:id/balls`) or simulator generation (`simulatorService.js` + `deliveryGenerator.js`), authoritative `scoringEngine.js` calculation, atomic persistence (`Ball`, `Match`, `Outbox`, `AIJob`) with standalone compensation rollback, Redis Pub/Sub fan-out, and frontend synchronization.

---

## 5. Real-Time Architecture (WebSocket, Redis Pub/Sub & Replay)

![Real-Time Architecture](./docs/architecture/05-realtime-architecture.svg)

Covers short-lived WebSocket ticket issuance (`POST /api/auth/ws-ticket`), match channel ref-counting (`matchSubscriptionManager`), cross-instance Redis Pub/Sub (`match:<id>:events`), `outboxPublisher` leasing and backoff, reconnect replay (`?since=<seq>` → `sync_complete`), and `onSyncComplete` REST catch-up.

---

## 6. AI Architecture (Synchronous & Asynchronous Pipelines)

![AI Architecture](./docs/architecture/06-ai-architecture.svg)

Separates synchronous interactive AI calls (`moderationService` with optional conservative `429` fallback, and `askMatchService` with state-keyed caching, grounding guard, deterministic fallback, and UI source attribution) from asynchronous background jobs (`AIJob` → `aiJobWorker` with `AI_WORKER_JOB_TYPES`, `AI_WORKER_MATCH_ID`, `AI_WORKER_CYCLE_NUMBER`, `AI_WORKER_MAX_JOBS_PER_RUN`, RPM pacing, and `429`/`503`/`504` cooldowns).

---

## 7. Database Architecture (All 9 MongoDB Collections)

![Database Architecture](./docs/architecture/07-database-architecture.svg)

Documents all 9 Mongoose collections (`User`, `Match`, `Ball`, `Prediction`, `ChatMessage`, `Outbox`, `AIJob`, `Commentary`, `InningsSummary`), embedded sub-documents (`firstInnings`, `extras`, `wicket`), unique and partial unique indexes, relationships, and the features reading/writing each collection.

---

## 8. Deployment / Runtime Architecture

![Deployment / Runtime Architecture](./docs/architecture/08-deployment-architecture.svg)

Shows the supported production topology: static React/Vite SPA (`frontend/dist/`), 1..N horizontally scalable Node.js backend instances sharing MongoDB (`MONGO_URI`) and Redis (`REDIS_URL`), leader-elected simulator, isolated/bounded AI job worker, and Google Gemini API (`GEMINI_API_KEY`).

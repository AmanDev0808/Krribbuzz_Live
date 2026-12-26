# Krikbuzz Live

Real-time cricket match centre built for live ball-by-ball score updates, reconnect-safe WebSocket delivery, over predictions & leaderboards, moderated fan chat, and grounded Gemini-powered AI features.

## Deployment URL

- **Frontend:** `PENDING_DEPLOYMENT_URL`
- **Backend API:** `PENDING_DEPLOYMENT_URL`
- **WebSocket:** `PENDING_WS_URL`

---

## Main Features

- **Live Scoreboard & Match Centre (`/match/demo`, `/match/:matchId`):** Authoritative server-calculated match state with an always-live looping demo match (`demo`).
- **Reconnect-Safe WebSocket Hub (`/ws`):** Sequence-numbered delivery stream with gap recovery, replay (`?since=<seq>`), `sync_complete`, and duplicate filtering across reconnects.
- **Ball-by-Ball & AI Commentary:** Real-time authoritative delivery facts paired with asynchronous Gemini-generated commentary per delivery.
- **Over Predictions & Live Leaderboard:** Fans predict total runs in the upcoming over using buckets `"0-5"`, `"6-10"`, and `"11+"` (10 pts exact, 3 pts adjacent), with automatic locking, settlement, leaderboard ranking, and authoritative personal prediction history (`/profile` and Match Room).
- **Moderated Fan Chat:** Persistent match chat protected by a Redis sliding-window rate limiter (`5` messages / `10s`, fails closed with `503`) and Gemini AI moderation (plus opt-in conservative quota fallback).
- **Ask Match (Grounded Q&A):** Answers match questions strictly from persisted match/ball records, caches identical match-state queries, falls back deterministically on provider unavailability, and labels every answer source (`AI Answer`, `Cached AI Answer`, `Match Data Fallback`, `Grounded Guard`).
- **AI Innings Summary:** Generates an overview and exactly **3 key highlights** when an innings completes, broadcast over WebSocket.
- **Admin Match Control (`/admin`):** Admin-only match creation, manual ball-by-ball scoring (runs, extras, wickets), second-innings transition, and simulator step control.
- **Authentication & RBAC:** JWT Bearer authentication with `bcrypt` password hashing, `fan` and `admin` roles, and protected WebSocket tickets (`POST /api/auth/ws-ticket`).

---

## Technology Stack

- **Frontend:** React + Vite (`frontend/`), React Router, Vitest + Testing Library, custom *Monsoon After Dark* CSS design system.
- **Backend:** Node.js (ES Modules), Express 5 (`backend/`), `ws` WebSockets, Zod validation, Helmet, CORS, `bcrypt`, `jsonwebtoken`.
- **Database:** MongoDB + Mongoose 9.
- **Pub/Sub & Rate Limiting:** Redis 6 (pub/sub fan-out + Lua sliding-window rate limiter).
- **AI Provider:** Google Gemini (`@google/genai`, default configured model `gemini-3.5-flash-lite`) with optional OpenAI provider support (`openai`).

For detailed system architecture, sequence diagrams, database ER diagrams, Redis/WebSocket fan-out, AI job pipelines, and failure-handling trade-offs, see **[ARCHITECTURE.md](./ARCHITECTURE.md)**.

---

## Local Setup

### Prerequisites
- Node.js `20+`
- MongoDB running locally (default `mongodb://127.0.0.1:27017/krikbuzz_live`) or MongoDB Atlas
- Redis running locally (default `redis://127.0.0.1:6379`) or managed Redis

### 1. Configure Environment Variables

Copy the example files and fill in your local values (never commit `.env` files):

```bash
# Backend
cp backend/.env.example backend/.env

# Frontend
cp frontend/.env.example frontend/.env
```

Required backend variables (see `backend/.env.example`):
- `MONGO_URI` — MongoDB connection string (`mongodb://...` or `mongodb+srv://...`)
- `REDIS_URL` — Redis connection string (`redis://...` or `rediss://...`)
- `JWT_SECRET` — minimum 16-character secret string
- `MODERATION_PROVIDER` — `gemini` | `openai` | `local` | `disabled`
- `AI_PROVIDER` — `gemini` | `openai` | `disabled`
- `GEMINI_API_KEY` — required when `AI_PROVIDER=gemini` or `MODERATION_PROVIDER=gemini`

Frontend variables (see `frontend/.env.example`):
- `VITE_API_BASE_URL=http://localhost:4000`
- `VITE_WS_BASE_URL=ws://localhost:4000`

### 2. Install & Run

```bash
# Terminal 1 — Backend (http://localhost:4000)
cd backend
npm install
npm run dev

# Terminal 2 — Frontend (http://localhost:5173)
cd frontend
npm install
npm run dev
```

---

## AI Usage, Quota Limitations & Safe Worker Controls

Krikbuzz Live supports the Gemini Developer API Free Tier (`gemini-3.5-flash-lite`, **500 requests/day** limit). Because the continuous simulator can generate ~24 balls/minute, background `AIJob` processing is decoupled from interactive AI features using these optional variables in `backend/.env.example`:

- `AI_WORKER_ENABLED=true` — set to `false` to disable background commentary/summary draining while keeping **Ask Match** and **Fan Chat Moderation** active.
- `AI_WORKER_JOB_TYPES=` — restrict claimed jobs to `innings_summary` or `commentary`.
- `AI_WORKER_MATCH_ID=` — restrict claimed jobs to a specific 24-character match ObjectId.
- `AI_WORKER_CYCLE_NUMBER=` — restrict claimed jobs to a specific match cycle.
- `AI_WORKER_MAX_JOBS_PER_RUN=` — optional positive integer cap on claimed jobs per worker run (unlimited when omitted).
- `MODERATION_QUOTA_FALLBACK_ENABLED=false` — optional conservative deterministic fallback strictly on `HTTP 429` quota exhaustion (timeouts, malformed responses, and uncertain messages still fail closed with `HTTP 503`).

---

## Demo / Test Accounts

No real production credentials are stored in this repository. To test locally:
- **Fan account:** Register via `/signup` (`POST /api/auth/signup`), which always assigns the `fan` role (client-supplied roles are ignored).
- **Admin account:** Provision a user in your local MongoDB database with `role: "admin"` to access `/admin` and scoring/simulation endpoints.

---

## API & WebSocket Overview

| Method | Path | Auth | Purpose |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/health` | Public | Health check (`{ "status": "ok" }`) |
| `POST` | `/api/auth/signup` | Public | Register a fan account |
| `POST` | `/api/auth/login` | Public | Sign in and receive JWT Bearer token |
| `POST` | `/api/auth/ws-ticket` | Bearer | Issue short-lived WebSocket ticket |
| `GET` | `/api/matches` | Public | List matches |
| `POST` | `/api/matches` | Admin | Create a match |
| `GET` | `/api/matches/:id` | Public | Match details (supports literal `demo`) |
| `GET` | `/api/matches/:id/balls?since=<seq>` | Public | Deliveries after `seq` |
| `POST` | `/api/matches/:id/balls` | Admin | Record a delivery |
| `POST` | `/api/matches/:id/innings` | Admin | Start second innings |
| `POST` | `/api/matches/:id/simulate` | Admin | Advance simulator one step |
| `POST` | `/api/matches/:id/predictions` | Fan | Submit over prediction (`"0-5"`, `"6-10"`, `"11+"`) |
| `GET` | `/api/matches/:id/predictions/me` | Fan | Personal prediction history |
| `GET` | `/api/matches/:id/leaderboard` | Public | Match prediction leaderboard |
| `POST` | `/api/matches/:id/chat` | Fan | Send moderated chat message |
| `GET` | `/api/matches/:id/chat` | Fan | Paginated chat history |
| `POST` | `/api/matches/:id/ask` | Fan | Ask Match grounded Q&A |
| `GET` | `/api/matches/:id/commentary` | Fan | Paginated ball-by-ball AI commentary |
| `GET` | `/api/matches/:id/summary` | Fan | AI innings summary with 3 highlights |
| `WS` | `/ws?matchId=<id>&since=<seq>` | Ticket | Live delivery, chat, prediction, commentary & summary events |

---

## Feature Status & Verification

| Area | Status |
| :--- | :--- |
| Auth & RBAC (`signup`, `login`, `ws-ticket`) | Implemented & verified |
| Live Scoreboard, Simulator & `demo` match | Implemented & verified |
| WebSocket Fan-Out, Reconnect & Replay | Implemented & verified |
| Predictions, Settlement, Leaderboard & Personal History | Implemented & verified |
| Fan Chat, Redis Rate Limiter & Gemini Moderation | Implemented & live-verified (`gemini-3.5-flash-lite`) |
| Ask Match, Caching, Fallback & Source Attribution | Implemented & live-verified (`gemini-3.5-flash-lite`) |
| AI Commentary (bounded worker) & 3-Highlight Innings Summary | Implemented & live-verified (`gemini-3.5-flash-lite`) |
| Responsive UI, Profile & Admin Dashboard | Implemented & verified |

### Latest Automated Test & Build Results

- **Backend tests** (`cd backend; npx vitest run --maxWorkers=2`): **11/11** test files passed, **129/129** tests passed (`0` failed, `0` skipped).
- **Frontend tests** (`cd frontend; npx vitest run --maxWorkers=2`): **9/9** test files passed, **32/32** tests passed (`0` failed, `0` skipped).
- **Frontend production build** (`cd frontend; npm run build`): **Passed** (`vite v6.4.6`, `88` modules).

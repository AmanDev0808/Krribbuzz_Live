# Krikbuzz Live — Block-and-Arrow System Architecture

> Every module, route, model, service, and event name below is taken directly from `frontend/src/` and `backend/src/`. All eight primary architecture diagrams are Mermaid `flowchart` block diagrams.

---

## 1. Complete End-to-End System Architecture

```mermaid
flowchart TB
  subgraph Client["Browser"]
    Browser["User Browser"]
  end

  subgraph Frontend["Frontend — React + Vite (frontend/src)"]
    ReactApp["App.jsx + RouterProvider"]
    Pages["Pages\nLanding | Login | Signup\nMatchPage | Profile | AdminPage"]
    StateHooks["AuthContext + Custom Hooks\nuseMatch | useMatchSocket\nuseMatchCommentary | useMatchPredictions\nuseMatchLeaderboard | useMatchChat\nuseMatchAskAndSummary"]
    APIClient["REST Client\nclient.js | authApi.js | matchApi.js"]
    WSClient["WebSocket Client\nuseMatchSocket.js"]
  end

  subgraph Backend["Backend — Express 5 + ws (backend/src)"]
    MW["Middleware\nhelmet | cors | express.json(16kb)\nauthenticate | authorizeRoles | validate"]
    Routes["Routes\n/api/health | /api/auth | /api/matches"]
    Controllers["Controllers\nhealthController | authController\nmatchController"]
    Services["Services\nauthService | matchService | scoringEngine\npredictionService | chatService | askMatchService\nmoderationService | wsTicketService"]
    WSHub["WebSocket Hub (/ws)\nwsService | matchSubscriptionManager"]
    OutboxPub["outboxPublisher\n(Change Stream / Poll)"]
    AIWorker["aiJobWorker + aiJobReconciliation\n+ aiUsageTracker"]
    AIProv["aiProvider.js\ncreateGeminiProvider | createOpenAIProvider"]
    RateLim["chatRateLimiter.js\n(Lua Sliding Window)"]
    Sim["simulatorService + leaderElection\n+ deliveryGenerator"]
  end

  subgraph Infra["Infrastructure"]
    Mongo[("MongoDB\n9 Collections")]
    Redis[("Redis\nPub/Sub + Rate-Limit Keys")]
  end

  subgraph External["External Services"]
    Gemini["Google Gemini API\n(@google/genai)"]
    OpenAI["OpenAI API\n(optional)"]
  end

  Browser --> ReactApp --> Pages --> StateHooks
  StateHooks --> APIClient
  StateHooks --> WSClient

  APIClient -- "HTTP/REST + Bearer JWT (sync)" --> MW
  WSClient <-- "WebSocket /ws (async)" --> WSHub

  MW --> Routes --> Controllers --> Services
  Services -- "DB read/write (sync)" --> Mongo
  Services -- "Lua EVAL (sync)" --> RateLim --> Redis
  Services -- "Moderate / Ask (sync)" --> AIProv

  Sim -- "recordDelivery (async)" --> Mongo
  Mongo -- "Change Stream / Poll (async)" --> OutboxPub
  OutboxPub -- "Redis Pub/Sub PUBLISH" --> Redis
  Redis -- "Redis Pub/Sub SUBSCRIBE" --> WSHub

  AIWorker -- "Claim & persist (async)" --> Mongo
  AIWorker -- "Commentary / Summary (async)" --> AIProv
  AIProv -- "HTTPS AI request" --> Gemini
  AIProv -. "HTTPS AI request (optional)" .-> OpenAI
```

---

## 2. Detailed Frontend Block Diagram

```mermaid
flowchart LR
  subgraph Bootstrap["Bootstrap & Shell"]
    Main["main.jsx"]
    App["App.jsx"]
    AuthCtx["AuthContext.jsx\n(localStorage JWT)"]
    Router["app/router.jsx\n(createBrowserRouter)"]
    Guards["ProtectedRoute.jsx\nPublicOnlyRoute"]
    Shell["AppShell.jsx\n(Header + Mobile Drawer)"]
  end

  subgraph Pages["Pages"]
    Landing["LandingPage.jsx\n(/)"]
    Login["LoginPage.jsx\n(/login)"]
    Signup["SignupPage.jsx\n(/signup)"]
    Match["MatchPage.jsx\n(/match/:matchId)"]
    Profile["ProfilePage.jsx\n(/profile)"]
    Admin["AdminPage.jsx\n(/admin)"]
    NotFound["RoutePlaceholder.jsx\n(*)"]
  end

  subgraph MatchUI["Match Centre Components"]
    ScoreUI["Scoreboard | InningsInfo\nRecentDeliveries | ConnectionStatus"]
    CommUI["CommentaryTimeline"]
    PredUI["PredictionsPanel | LeaderboardPanel"]
    ChatUI["ChatPanel"]
    AskUI["AskMatchPanel\n(Ask Match + Innings Summary)"]
  end

  subgraph Hooks["Hooks & State"]
    HMatch["useMatch"]
    HSock["useMatchSocket"]
    HComm["useMatchCommentary"]
    HPred["useMatchPredictions"]
    HLead["useMatchLeaderboard"]
    HChat["useMatchChat"]
    HAsk["useMatchAskAndSummary"]
  end

  subgraph Clients["Network Clients"]
    Rest["services/api/client.js\nauthApi.js | matchApi.js"]
    WS["Browser WebSocket\n(/ws?matchId&since&ticket)"]
  end

  Main --> App --> AuthCtx --> Router --> Guards --> Shell
  Shell --> Landing & Login & Signup & Match & Profile & Admin & NotFound

  Match --> ScoreUI & CommUI & PredUI & ChatUI & AskUI
  ScoreUI --> HMatch
  CommUI --> HComm
  PredUI --> HPred & HLead
  ChatUI --> HChat
  AskUI --> HAsk
  Match --> HSock

  HMatch & HComm & HPred & HLead & HChat & HAsk -- "HTTP/REST" --> Rest
  HSock -- "POST /api/auth/ws-ticket" --> Rest
  HSock <-- "WebSocket events" --> WS
  Login & Signup & Profile & Admin & Landing -- "HTTP/REST" --> Rest
```

---

## 3. Detailed Backend Block Diagram

```mermaid
flowchart LR
  subgraph Boot["Server Bootstrap (index.js)"]
    Env["config/env.js\nloadEnv() + Zod"]
    DBConn["config/db.js\nconnectDB()"]
    RConn["config/redis.js\nconnectRedis() pub/sub"]
    HTTP["http.createServer(app)\n+ createWebSocketService()"]
    BG["Background Runners\nSettlementRecovery\nAIJobReconciliation\nOutboxPublisher\nSimulatorService\nAIJobWorker"]
  end

  subgraph Express["Express Pipeline (app.js)"]
    Sec["helmet() + cors()\n+ express.json(16kb)"]
    Route["Routes\nhealthRoutes.js\nauthRoutes.js\nmatchRoutes.js"]
    AuthMW["authenticate.js\n(HS256 JWT)"]
    RoleMW["authorizeRoles.js\n(admin | fan)"]
    ValMW["validate.js\n(Zod schemas)"]
    ErrMW["notFoundHandler\nerrorHandler (AppError)"]
  end

  subgraph Layer["Controllers & Services"]
    Ctrl["Controllers\nhealthController\nauthController\nmatchController"]
    Domain["Domain Services\nauthService | matchService\nscoringEngine | predictionService\nchatService | askMatchService\nmoderationService | wsTicketService"]
  end

  subgraph Persistence["Models & Infrastructure"]
    Models["Mongoose Models (9)\nUser | Match | Ball | Prediction\nChatMessage | Outbox | AIJob\nCommentary | InningsSummary"]
    Mongo[("MongoDB")]
    Redis[("Redis")]
    Gemini["Gemini API"]
  end

  Env --> DBConn --> RConn --> HTTP --> BG
  HTTP --> Sec --> Route --> AuthMW --> RoleMW --> ValMW --> Ctrl --> Domain
  Route -. "Error / 404" .-> ErrMW
  Ctrl -. "next(err)" .-> ErrMW

  Domain -- "DB read/write" --> Models --> Mongo
  Domain -- "Rate limit / PubSub" --> Redis
  Domain -- "Moderation / Ask" --> Gemini
```

---

## 4. Match Lifecycle Block Diagram

```mermaid
flowchart LR
  subgraph Setup["1. Match Setup"]
    AdminCreate["Admin\nPOST /api/matches"]
    MatchDoc["Match Created\n(lastSeq=0, cycleNumber=1)"]
  end

  subgraph Ingest["2. Ball Ingestion"]
    Manual["Manual Scoring\nPOST /api/matches/:id/balls"]
    SimLoop["Simulator Loop\nsimulatorService + deliveryGenerator"]
    Calc["scoringEngine.js\nRuns, Extras, Wickets,\nOvers, Target & Result"]
  end

  subgraph Atomic["3. Persistence (Txn / Compensation)"]
    BallW["Ball.create()"]
    MatchW["Match.updateOne()"]
    OutboxW["Outbox.create()\nDELIVERY_RECORDED"]
    JobW["AIJob.create()\ncommentary (+ innings_summary)"]
    PredSettle["predictionService\nLock / Settle (10 or 3 pts)\n+ LEADERBOARD_UPDATED"]
  end

  subgraph Fanout["4. Delivery & Sync"]
    Pub["outboxPublisher\nPUBLISH match:<id>:events"]
    Redis[("Redis Pub/Sub")]
    WS["wsService\nBroadcast to Room"]
    FE["MatchPage.jsx\nScoreboard | Balls\nPredictions | Leaderboard"]
  end

  AdminCreate --> MatchDoc
  MatchDoc --> Manual & SimLoop
  Manual & SimLoop --> Calc
  Calc --> BallW & MatchW & OutboxW & JobW
  Calc -. "Over / Innings boundary" .-> PredSettle
  PredSettle --> OutboxW

  OutboxW -- "async" --> Pub --> Redis --> WS -- "WebSocket" --> FE
  BallW -. "Error rollback" .-> MatchDoc
```

---

## 5. Real-Time Architecture Block Diagram (WebSocket, Redis & Replay)

```mermaid
flowchart LR
  subgraph Clients["Connected Clients"]
    C1["Browser Client A\n(useMatchSocket)"]
    C2["Browser Client B\n(on Instance 2)"]
    Reconn["Reconnecting Client\n(?since=lastSeq)"]
  end

  subgraph Inst1["Backend Instance 1"]
    Ticket["POST /api/auth/ws-ticket\n(wsTicketService)"]
    WS1["wsService (/ws)\nHeartbeat + Backpressure"]
    Sub1["matchSubscriptionManager\n(channel ref-count)"]
    Pub1["outboxPublisher\n(10s lease, backoff)"]
  end

  subgraph Shared["Shared Infrastructure"]
    Mongo[("MongoDB\nOutbox & Ball")]
    Redis[("Redis Pub/Sub\nmatch:<id>:events")]
  end

  subgraph Inst2["Backend Instance 2"]
    Sub2["matchSubscriptionManager"]
    WS2["wsService (/ws)"]
  end

  C1 -- "HTTP Bearer" --> Ticket
  C1 <-- "WebSocket" --> WS1
  Reconn -- "Upgrade ?matchId&since&ticket" --> WS1
  WS1 -- "Replay Ball (seq > since)" --> Mongo
  WS1 -- "Send missed balls + sync_complete" --> Reconn
  Reconn -. "onSyncComplete REST catch-up" .-> Mongo

  WS1 --> Sub1 -- "SUBSCRIBE" --> Redis
  Mongo -- "Claim pending Outbox" --> Pub1 -- "PUBLISH" --> Redis
  Redis -- "Deliver envelope" --> Sub1 & Sub2
  Sub2 --> WS2 -- "WebSocket" --> C2
```

---

## 6. AI Architecture Block Diagram (Sync vs. Async Pipelines)

```mermaid
flowchart LR
  subgraph SyncAI["Synchronous Interactive AI"]
    ChatIn["POST /api/matches/:id/chat"] --> ModSvc["moderationService\n(evaluateMessage)"]
    ModSvc -- "429 & opt-in enabled" --> SafeFB["evaluateSafeDeterministicFallback\n(allow / 422 / fail-closed 503)"]
    AskIn["POST /api/matches/:id/ask"] --> AskSvc["askMatchService\n(injection guard)"]
    AskSvc --> Cache{"State-Keyed Cache\n(TTL 5m, max 200)"}
    Cache -- "hit" --> CacheOut["200 { source: 'cache' }"]
    Cache -- "miss + quota OK" --> AskAI["aiProvider.answerMatchQuestion"]
    Cache -- "quota exhausted / error" --> AskFB["tryDeterministicMatchAnswer\n(source: 'deterministic_fallback')"]
  end

  subgraph AsyncAI["Asynchronous Background AI Queue"]
    Delivery["matchService / reconciliation"] --> Queue[("MongoDB AIJob\n(unique partial indexes)")]
    Queue --> Claim["aiJobWorker.claimNextPendingJob()\nFilters: jobTypes, matchId, cycleNumber\nPriority: innings_summary → commentary"]
    Claim --> Cap["Safety Controls\nmaxJobsPerRun | RPM pacing\n429/503/504 cooldowns"]
    Cap --> Dedup{"Output already\nexists?"}
    Dedup -- "no" --> Gen["aiProvider\n(JSON schema + AbortController)"]
    Dedup -- "yes" --> Done["Mark completed\n(deduplicated: true)"]
    Gen -- "success" --> Persist[("Commentary /\nInningsSummary")]
    Gen -- "error" --> Retry["Retry w/ backoff\nor mark failed"]
    Persist --> Outbox[("Outbox → Redis → WS")]
  end

  subgraph Provider["Provider & Metrics"]
    ModSvc --> Gemini["Google Gemini API\n(gemini-3.5-flash-lite)"]
    AskAI --> Gemini
    Gen --> Gemini
    Gemini --> Tracker["aiUsageTracker.js\n(per-feature metrics)"]
  end
```

---

## 7. Database Architecture Block Diagram (All 9 MongoDB Collections)

```mermaid
flowchart LR
  subgraph Auth["Identity"]
    User[("User\nUK: email\nR/W: Auth, Admin")]
  end

  subgraph Core["Match & Scoring"]
    Match[("Match\n(isDemo, lastSeq, cycleNumber,\nembedded firstInnings)\nR/W: Match, Admin, Sim, Ask")]
    Ball[("Ball\n(embedded extras, wicket)\nR/W: Scoring, Sim, WS Replay,\nAI Facts, Reconciliation")]
  end

  subgraph Fan["Fan Engagement"]
    Prediction[("Prediction\nUK: match+cycle+inn+over+user\nR/W: Predictions, Settlement,\nLeaderboard, Profile")]
    ChatMessage[("ChatMessage\nUK: messageId\nIdx: match+createdAt+_id\nR/W: Chat History & Send")]
  end

  subgraph Events["Event Delivery"]
    Outbox[("Outbox\nUK: eventId\nPUK: match+seq+eventType\nR/W: OutboxPublisher, Scoring,\nChat, Predictions, AIWorker")]
  end

  subgraph AI["AI Pipeline"]
    AIJob[("AIJob\nPUK: commentary & summary\nClaim idx: status+nextAttemptAt\nR/W: AIWorker, Reconciliation")]
    Commentary[("Commentary\nUK: match+seq\nR/W: AIWorker, GET /commentary")]
    InningsSummary[("InningsSummary\nUK: match+cycle+innings\n(highlights length === 3)\nR/W: AIWorker, GET /summary")]
  end

  User -- "1:N submits" --> Prediction
  User -- "1:N sends" --> ChatMessage
  Match -- "1:N records" --> Ball
  Match -- "1:N receives" --> Prediction
  Match -- "1:N hosts" --> ChatMessage
  Match -- "1:N emits" --> Outbox
  Match -- "1:N queues" --> AIJob
  Match -- "1:N describes" --> Commentary
  Match -- "1:N summarizes" --> InningsSummary
  AIJob -- "produces" --> Commentary
  AIJob -- "produces" --> InningsSummary
  Ball -- "facts for" --> AIJob
```

*`UK` = Unique Index, `PUK` = Partial Unique Index.*

---

## 8. Deployment / Runtime Architecture Block Diagram

```mermaid
flowchart TB
  subgraph Edge["Client Runtime"]
    Browser["Browser SPA\n(React + Vite static build: frontend/dist/)"]
  end

  subgraph Compute["Backend Runtime (1..N Node.js Instances)"]
    subgraph Node1["Backend Instance 1 (instance-1)"]
      HTTP1["Express HTTP Server\n(:PORT, /api/*)"]
      WS1["WebSocket Server\n(/ws)"]
      Out1["outboxPublisher"]
      Sim1["simulatorService\n(leader-elected, SIMULATOR_ENABLED)"]
      AIW1["aiJobWorker\n(AI_WORKER_ENABLED, bounded/filtered)"]
      Rec1["SettlementRecovery &\nAIJobReconciliation"]
    end

    subgraph NodeN["Backend Instance N (optional horizontal scale)"]
      HTTPN["Express HTTP Server"]
      WSN["WebSocket Server (/ws)"]
      OutN["outboxPublisher"]
    end
  end

  subgraph Data["Managed / Local Data Services"]
    Mongo[("MongoDB\n(MONGO_URI)")]
    Redis[("Redis\n(REDIS_URL — pub + sub)")]
  end

  subgraph AIExt["External AI Provider"]
    Gemini["Google Gemini API\n(GEMINI_API_KEY, gemini-3.5-flash-lite)"]
  end

  Browser -- "HTTPS / REST" --> HTTP1 & HTTPN
  Browser <-- "WSS / WebSocket" --> WS1 & WSN

  HTTP1 & HTTPN -- "Mongoose" --> Mongo
  Out1 & OutN -- "Read/Claim" --> Mongo
  Sim1 & AIW1 & Rec1 -- "Read/Write" --> Mongo

  HTTP1 & HTTPN -- "Lua Rate Limit" --> Redis
  Out1 & OutN -- "PUBLISH" --> Redis
  Redis -- "SUBSCRIBE" --> WS1 & WSN

  HTTP1 & AIW1 -- "HTTPS" --> Gemini
```

---

## Notes & Design Trade-Offs

- **Async AI Isolation:** Ball scoring, WebSocket fan-out, and scoreboard updates never wait on Gemini latency or quota limits.
- **Fail-Closed Safety:** Chat rate limiting (`503 RATE_LIMIT_UNAVAILABLE`) and default chat moderation (`503 MODERATION_UNAVAILABLE`) fail closed on outages; opt-in `MODERATION_QUOTA_FALLBACK_ENABLED=true` applies a conservative check strictly on `HTTP 429`.
- **In-Memory vs. Durable State:** Ask Match response cache and daily quota cooldown flags live in memory (fast, zero DB overhead) while `AIJob`, `Outbox`, `Commentary`, and `InningsSummary` persist durably in MongoDB.
- **Queue Safety Controls:** `AI_WORKER_ENABLED`, `AI_WORKER_JOB_TYPES`, `AI_WORKER_MATCH_ID`, `AI_WORKER_CYCLE_NUMBER`, and `AI_WORKER_MAX_JOBS_PER_RUN` prevent background workers from draining unintended historical cycles against the Gemini Free Tier (`500` requests/day).
- **Standalone & Replica Set MongoDB:** Writes use transactions when replica sets are available and automatic compensating rollbacks on standalone MongoDB instances.

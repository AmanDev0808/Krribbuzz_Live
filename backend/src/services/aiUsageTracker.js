const FEATURES = Object.freeze(['moderation', 'ask_match', 'innings_summary', 'commentary']);

function createEmptyFeatureStats() {
  return {
    requests: 0,
    successes: 0,
    rateLimited429: 0,
    failures: 0,
    retries: 0,
    cacheHits: 0,
    deterministicFallbacks: 0,
  };
}

function createInitialState() {
  const byFeature = {};
  for (const f of FEATURES) {
    byFeature[f] = createEmptyFeatureStats();
  }
  return {
    totalRequests: 0,
    successfulRequests: 0,
    rateLimited429: 0,
    failedRequests: 0,
    retries: 0,
    cacheHits: 0,
    deterministicFallbacks: 0,
    quotaScope: null,
    quotaExhaustedUntilMs: 0,
    lastQuotaMessage: null,
    lastQuotaAt: null,
    byFeature,
  };
}

const state = createInitialState();

function getFeatureBucket(feature) {
  if (!state.byFeature[feature]) {
    state.byFeature[feature] = createEmptyFeatureStats();
  }
  return state.byFeature[feature];
}

export function resetAIUsageTracker() {
  const fresh = createInitialState();
  Object.assign(state, fresh);
}

export function recordAIRequest(feature) {
  state.totalRequests += 1;
  getFeatureBucket(feature).requests += 1;
}

export function recordAISuccess(feature) {
  state.successfulRequests += 1;
  getFeatureBucket(feature).successes += 1;
  if (state.quotaScope === 'rpm' && Date.now() >= state.quotaExhaustedUntilMs) {
    state.quotaScope = null;
  }
}

export function recordAIRetry(feature) {
  state.retries += 1;
  getFeatureBucket(feature).retries += 1;
}

export function recordAICacheHit(feature) {
  state.cacheHits += 1;
  getFeatureBucket(feature).cacheHits += 1;
}

export function recordAIDeterministicFallback(feature) {
  state.deterministicFallbacks += 1;
  getFeatureBucket(feature).deterministicFallbacks += 1;
}

export function recordAIFailure(feature, { isRateLimited = false, isDailyQuota = false, retryDelayMs = 0, message = null } = {}) {
  state.failedRequests += 1;
  const bucket = getFeatureBucket(feature);
  bucket.failures += 1;

  if (isRateLimited) {
    state.rateLimited429 += 1;
    bucket.rateLimited429 += 1;
    const now = Date.now();
    const effectiveDelay = Math.max(0, Number(retryDelayMs) || 0);
    const until = now + (effectiveDelay > 0 ? effectiveDelay : 30_000);

    if (isDailyQuota) {
      state.quotaScope = 'daily';
      state.quotaExhaustedUntilMs = Math.max(state.quotaExhaustedUntilMs, until);
    } else if (state.quotaScope !== 'daily') {
      state.quotaScope = 'rpm';
      state.quotaExhaustedUntilMs = Math.max(state.quotaExhaustedUntilMs, until);
    }

    if (message) {
      state.lastQuotaMessage = String(message).slice(0, 240);
    }
    state.lastQuotaAt = new Date(now).toISOString();
  }
}

export function isDailyQuotaExhausted(now = Date.now()) {
  if (state.quotaScope !== 'daily') return false;
  if (now >= state.quotaExhaustedUntilMs) {
    state.quotaScope = null;
    state.quotaExhaustedUntilMs = 0;
    return false;
  }
  return true;
}

export function getQuotaCooldownRemainingMs(now = Date.now()) {
  return Math.max(0, state.quotaExhaustedUntilMs - now);
}

export function getAIUsageSnapshot(now = Date.now()) {
  const byFeatureCopy = {};
  for (const [k, v] of Object.entries(state.byFeature)) {
    byFeatureCopy[k] = { ...v };
  }

  return {
    totalRequests: state.totalRequests,
    successfulRequests: state.successfulRequests,
    rateLimited429: state.rateLimited429,
    failedRequests: state.failedRequests,
    retries: state.retries,
    cacheHits: state.cacheHits,
    deterministicFallbacks: state.deterministicFallbacks,
    dailyQuotaExhausted: isDailyQuotaExhausted(now),
    quotaScope: state.quotaScope,
    cooldownRemainingMs: getQuotaCooldownRemainingMs(now),
    lastQuotaAt: state.lastQuotaAt,
    lastQuotaMessage: state.lastQuotaMessage,
    byFeature: byFeatureCopy,
  };
}

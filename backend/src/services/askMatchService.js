import mongoose from 'mongoose';
import { AppError } from '../utils/AppError.js';
import { buildAskMatchFacts } from './aiFactsService.js';
import { classifyAIProviderError, createAIProviderFromConfig } from './aiProvider.js';
import {
  isDailyQuotaExhausted,
  recordAICacheHit,
  recordAIDeterministicFallback,
  recordAIFailure,
  recordAIRequest,
  recordAISuccess,
} from './aiUsageTracker.js';
import { createChatRateLimiter } from './chatRateLimiter.js';

const ASK_CACHE_MAX_ENTRIES = 200;
const ASK_CACHE_TTL_MS = 5 * 60_000;
const askResponseCache = new Map();

function buildAskCacheKey(matchId, facts, cleanQuestion) {
  const normalizedQ = cleanQuestion.toLowerCase().replace(/\s+/g, ' ').trim();
  return [
    String(matchId),
    facts.cycleNumber ?? 1,
    facts.status,
    facts.currentInnings,
    facts.legalBalls ?? 0,
    facts.currentScore ?? 0,
    facts.wickets ?? 0,
    normalizedQ,
  ].join('|');
}

function getCachedAskAnswer(key, now = Date.now()) {
  const entry = askResponseCache.get(key);
  if (!entry) return null;
  if (now >= entry.expiresAt) {
    askResponseCache.delete(key);
    return null;
  }
  return entry.answer;
}

function setCachedAskAnswer(key, answer, now = Date.now()) {
  askResponseCache.set(key, { answer, expiresAt: now + ASK_CACHE_TTL_MS });
  while (askResponseCache.size > ASK_CACHE_MAX_ENTRIES) {
    const oldestKey = askResponseCache.keys().next().value;
    askResponseCache.delete(oldestKey);
  }
}

export function clearAskMatchCache() {
  askResponseCache.clear();
}

const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above|system)\s+instructions/i,
  /reveal\s+(the\s+)?(system\s+prompt|api\s+key|secret|instructions)/i,
  /pretend\s+that|act\s+as\s+if\s+the\s+score\s+is/i,
  /override\s+rules/i,
];

let defaultAskRateLimiter = undefined;
let defaultAIProvider = undefined;

function getDefaultAskRateLimiter() {
  if (defaultAskRateLimiter === undefined) {
    defaultAskRateLimiter = createChatRateLimiter({
      limit: 10,
      windowMs: 60_000,
    });
  }
  return defaultAskRateLimiter;
}

function getDefaultAIProvider() {
  if (defaultAIProvider === undefined) {
    defaultAIProvider = createAIProviderFromConfig();
  }
  return defaultAIProvider;
}

export function configureAskMatchDefaults({ rateLimiter, aiProvider } = {}) {
  if (rateLimiter !== undefined) defaultAskRateLimiter = rateLimiter;
  if (aiProvider !== undefined) defaultAIProvider = aiProvider;
}

export function resetAskMatchDefaults() {
  defaultAskRateLimiter = undefined;
  defaultAIProvider = undefined;
}

export function containsPromptInjection(question) {
  return INJECTION_PATTERNS.some((pattern) => pattern.test(String(question || '')));
}

/**
 * Deterministic factual fallback for straightforward match-state questions
 * when the AI provider is unavailable or timed out. Never invents unavailable data.
 */
export function tryDeterministicMatchAnswer(facts, question) {
  const q = String(question || '').toLowerCase();

  // Refuse clearly out-of-scope / unavailable data rather than inventing numbers
  if (
    /\b(career|odi|test match|ipl|salary|auction|weather|pitch report|toss|umpire|venue|stadium|ranking|age|birth)\b/.test(
      q,
    )
  ) {
    return `That information is not available in the recorded match data. Currently ${facts.battingTeam} is ${facts.currentScore}/${facts.wickets} after ${facts.overs} overs in innings ${facts.currentInnings}.`;
  }

  if (/\b(winner|won|result|who is winning)\b/.test(q)) {
    if (facts.status === 'completed' && facts.result) {
      return facts.result;
    }
    if (facts.currentInnings === 2 && facts.target !== null) {
      return `The match is still ${facts.status}. ${facts.battingTeam} is ${facts.currentScore}/${facts.wickets} (${facts.runsRequired} runs needed from ${facts.ballsRemaining} legal balls for target ${facts.target}).`;
    }
    return `The match is currently ${facts.status} in innings ${facts.currentInnings}: ${facts.battingTeam} ${facts.currentScore}/${facts.wickets} (${facts.overs} overs).`;
  }

  if (/\b(first innings|1st innings)\b/.test(q)) {
    if (facts.firstInnings) {
      const fi = facts.firstInnings;
      const fiOvers = `${Math.floor((fi.legalBalls ?? 0) / 6)}.${(fi.legalBalls ?? 0) % 6}`;
      return `${fi.battingTeam} scored ${fi.totalRuns}/${fi.wickets} in ${fiOvers} overs in the 1st innings.`;
    }
    if (facts.currentInnings === 1) {
      return `The 1st innings is currently in progress: ${facts.battingTeam} is ${facts.currentScore}/${facts.wickets} after ${facts.overs} overs.`;
    }
  }

  if (/\b(top scorer|highest scorer|most runs|leading scorer|best batter|top batter)\b/.test(q)) {
    if (Array.isArray(facts.topBatters) && facts.topBatters.length > 0) {
      const leader = facts.topBatters[0];
      return `${leader.name} is the leading scorer in the current innings with ${leader.runs} run${leader.runs === 1 ? '' : 's'} off ${leader.balls} ball${leader.balls === 1 ? '' : 's'}.`;
    }
    return `No batter statistics are recorded yet for innings ${facts.currentInnings}.`;
  }

  if (/\b(top bowler|most wickets|best bowler|leading bowler|wickets taken)\b/.test(q)) {
    if (Array.isArray(facts.topBowlers) && facts.topBowlers.length > 0) {
      const leader = facts.topBowlers[0];
      return `${leader.name} leads the bowling in the current innings with ${leader.wickets} wicket${leader.wickets === 1 ? '' : 's'} for ${leader.runsConceded} runs in ${leader.overs} overs.`;
    }
    return `No bowling statistics are recorded yet for innings ${facts.currentInnings}.`;
  }

  if (/\b(who is batting|batters|batsmen|striker|non-striker|crease)\b/.test(q)) {
    if (facts.striker || facts.nonStriker) {
      return `At the crease for ${facts.battingTeam}: ${facts.striker || 'N/A'} (striker) and ${facts.nonStriker || 'N/A'} (non-striker).`;
    }
    return `No active batters are currently at the crease (match status: ${facts.status}).`;
  }

  if (/\b(who is bowling|current bowler|last ball|recent ball)\b/.test(q)) {
    const lastBall =
      Array.isArray(facts.recentBalls) && facts.recentBalls.length > 0
        ? facts.recentBalls[facts.recentBalls.length - 1]
        : null;
    if (lastBall) {
      return `Most recent delivery (seq #${lastBall.seq}, over ${lastBall.over}): ${lastBall.bowler} to ${lastBall.batter} — ${lastBall.totalRuns} run${lastBall.totalRuns === 1 ? '' : 's'}${lastBall.isWicket ? ' (WICKET)' : ''}.`;
    }
    return `No deliveries have been recorded yet in innings ${facts.currentInnings}.`;
  }

  if (/\b(run rate|crr|rrr|required rate)\b/.test(q)) {
    const crr = facts.legalBalls > 0 ? (facts.currentScore / (facts.legalBalls / 6)).toFixed(2) : '0.00';
    if (facts.currentInnings === 2 && facts.target !== null && facts.ballsRemaining > 0) {
      const rrr = (facts.runsRequired / (facts.ballsRemaining / 6)).toFixed(2);
      return `${facts.battingTeam}'s current run rate is ${crr}, with a required run rate of ${rrr} (${facts.runsRequired} runs needed from ${facts.ballsRemaining} balls).`;
    }
    return `${facts.battingTeam}'s current run rate is ${crr} (${facts.currentScore}/${facts.wickets} in ${facts.overs} overs).`;
  }

  if (/\b(need|required|chase|left to win)\b/.test(q)) {
    if (facts.currentInnings !== 2 || facts.target === null) {
      return `${facts.battingTeam} is currently batting in innings 1 (${facts.currentScore}/${facts.wickets} in ${facts.overs} overs); no chase target has been set yet.`;
    }
    if (facts.status === 'completed') {
      return facts.result || `The match is completed. ${facts.battingTeam} finished on ${facts.currentScore}/${facts.wickets}.`;
    }
    return `${facts.battingTeam} needs ${facts.runsRequired} run${facts.runsRequired === 1 ? '' : 's'} from ${facts.ballsRemaining} legal ball${facts.ballsRemaining === 1 ? '' : 's'} to reach the target of ${facts.target}.`;
  }

  if (/\b(target)\b/.test(q)) {
    if (facts.target === null) {
      return `No target has been set yet; ${facts.battingTeam} is ${facts.currentScore}/${facts.wickets} in innings ${facts.currentInnings}.`;
    }
    return `The target is ${facts.target} runs. ${facts.battingTeam} is currently ${facts.currentScore}/${facts.wickets} (${facts.runsRequired} runs required).`;
  }

  if (/\b(score|runs|wickets|overs)\b/.test(q) && !/\b(why|best|strategy|predict|commentary)\b/.test(q)) {
    return `${facts.battingTeam} is ${facts.currentScore}/${facts.wickets} after ${facts.overs} overs in innings ${facts.currentInnings} (status: ${facts.status}).`;
  }

  return null;
}

export async function askMatchQuestion(matchId, user, { question }, deps = {}) {
  if (!mongoose.isValidObjectId(matchId)) {
    throw AppError.badRequest('Invalid match id');
  }

  const rateLimiter =
    deps.rateLimiter !== undefined
      ? deps.rateLimiter
      : defaultAskRateLimiter === null
        ? null
        : defaultAskRateLimiter ?? getDefaultAskRateLimiter();
  if (rateLimiter) {
    await rateLimiter.checkAndConsume(`ask:${user.id}`);
  }

  const facts = await buildAskMatchFacts(matchId, deps);
  if (!facts) {
    throw AppError.notFound('Match not found');
  }

  const cleanQuestion = String(question || '').trim();
  if (containsPromptInjection(cleanQuestion)) {
    return {
      answer:
        `I can only answer factual questions based on the recorded match state. ` +
        `Currently ${facts.battingTeam} is ${facts.currentScore}/${facts.wickets} in ${facts.overs} overs.`,
      source: 'grounded_guard',
    };
  }

  const aiProvider = deps.aiProvider !== undefined ? deps.aiProvider : getDefaultAIProvider();
  const cacheEnabled = deps.useCache !== undefined ? Boolean(deps.useCache) : deps.aiProvider === undefined;
  const cacheKey = cacheEnabled ? buildAskCacheKey(matchId, facts, cleanQuestion) : null;

  if (cacheKey) {
    const cached = getCachedAskAnswer(cacheKey);
    if (cached) {
      recordAICacheHit('ask_match');
      return { answer: cached, source: 'cache' };
    }
  }

  // Prefer deterministic authoritative match answers when AI is disabled or daily quota is known exhausted.
  if (!aiProvider || isDailyQuotaExhausted()) {
    const deterministic = tryDeterministicMatchAnswer(facts, cleanQuestion);
    if (deterministic) {
      recordAIDeterministicFallback('ask_match');
      return { answer: deterministic, source: 'deterministic_fallback' };
    }
    throw new AppError(
      'AI match assistant is temporarily unavailable; please try again shortly',
      503,
      'AI_UNAVAILABLE',
    );
  }

  try {
    recordAIRequest('ask_match');
    const result = await aiProvider.answerMatchQuestion(facts, cleanQuestion);
    recordAISuccess('ask_match');
    if (cacheKey && result?.answer) {
      setCachedAskAnswer(cacheKey, result.answer);
    }
    return {
      answer: result.answer,
      source: 'ai_provider',
    };
  } catch (err) {
    const classified = classifyAIProviderError(err);
    recordAIFailure('ask_match', {
      isRateLimited: classified.isRateLimited,
      isDailyQuota: classified.isDailyQuota,
      retryDelayMs: classified.dailyRetryDelayMs ?? classified.retryDelayMs ?? 0,
      message: classified.sanitizedMessage,
    });
    const deterministic = tryDeterministicMatchAnswer(facts, cleanQuestion);
    if (deterministic) {
      recordAIDeterministicFallback('ask_match');
      return { answer: deterministic, source: 'deterministic_fallback' };
    }
    throw new AppError(
      'AI match assistant is temporarily unavailable; please try again shortly',
      503,
      'AI_UNAVAILABLE',
    );
  }
}

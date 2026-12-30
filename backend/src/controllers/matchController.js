import {
  getMatchCommentary,
  getMatchInningsSummary,
} from '../services/aiJobWorker.js';
import { askMatchQuestion } from '../services/askMatchService.js';
import {
  getChatHistory,
  submitChatMessage,
} from '../services/chatService.js';
import {
  createMatch,
  getMatchBalls,
  listMatches,
  recordDelivery,
  resolveMatch,
  resolveMatchId,
  startSecondInnings,
} from '../services/matchService.js';
import {
  getMatchLeaderboard,
  getMyPredictions,
  submitPrediction,
} from '../services/predictionService.js';
import { simulateSingleStep } from '../services/simulatorService.js';

export async function createMatchHandler(req, res, next) {
  try {
    const match = await createMatch(req.validated.body);
    return res.status(201).json({ match });
  } catch (err) {
    return next(err);
  }
}

export async function listMatchesHandler(req, res, next) {
  try {
    const matches = await listMatches(req.validated.query);
    return res.status(200).json({ matches });
  } catch (err) {
    return next(err);
  }
}

export async function getMatchHandler(req, res, next) {
  try {
    const { match } = await resolveMatch(req.validated.params.id, undefined, {
      loadMatch: true,
    });
    return res.status(200).json({ match });
  } catch (err) {
    return next(err);
  }
}

export async function getMatchBallsHandler(req, res, next) {
  try {
    const { matchId } = await resolveMatch(req.validated.params.id, undefined, {
      loadMatch: true,
    });
    const balls = await getMatchBalls(matchId, {
      ...req.validated.query,
      skipMatchCheck: true,
    });
    return res.status(200).json({ balls });
  } catch (err) {
    return next(err);
  }
}

export async function recordDeliveryHandler(req, res, next) {
  try {
    const matchId = await resolveMatchId(req.validated.params.id);
    const result = await recordDelivery(matchId, req.validated.body);
    return res.status(201).json({
      ball: result.ball,
      match: result.match,
    });
  } catch (err) {
    return next(err);
  }
}

export function createSimulateMatchHandler(options = {}) {
  return async function simulateMatchHandler(req, res, next) {
    try {
      const matchId = await resolveMatchId(req.validated.params.id);
      const simulatorService =
        typeof options.getSimulatorService === 'function'
          ? options.getSimulatorService()
          : options.simulatorService ?? null;
      const result = await simulateSingleStep(matchId, { simulatorService });

      if (result?.ball) {
        return res.status(201).json({
          ball: result.ball,
          match: result.match,
        });
      }

      return res.status(200).json({ match: result.match });
    } catch (err) {
      return next(err);
    }
  };
}

export async function startSecondInningsHandler(req, res, next) {
  try {
    const matchId = await resolveMatchId(req.validated.params.id);
    const match = await startSecondInnings(matchId, req.validated.body);
    return res.status(200).json({ match });
  } catch (err) {
    return next(err);
  }
}

export async function submitPredictionHandler(req, res, next) {
  try {
    const matchId = await resolveMatchId(req.validated.params.id);
    const result = await submitPrediction(
      matchId,
      req.user.id,
      req.validated.body,
    );
    return res.status(201).json({ prediction: result.prediction });
  } catch (err) {
    return next(err);
  }
}

export async function getMyPredictionsHandler(req, res, next) {
  try {
    const matchId = await resolveMatchId(req.validated.params.id);
    const { cycleNumber } = req.validated.query;
    const result = await getMyPredictions(matchId, req.user.id, { cycleNumber });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

export async function getLeaderboardHandler(req, res, next) {
  try {
    const { matchId } = await resolveMatch(req.validated.params.id, undefined, {
      loadMatch: true,
    });
    const { cycleNumber, limit } = req.validated.query;
    const leaderboard = await getMatchLeaderboard(matchId, { cycleNumber, limit });
    return res.status(200).json({
      matchId,
      ...(cycleNumber !== undefined ? { cycleNumber } : {}),
      leaderboard,
    });
  } catch (err) {
    return next(err);
  }
}

export async function submitChatMessageHandler(req, res, next) {
  try {
    const matchId = await resolveMatchId(req.validated.params.id);
    const result = await submitChatMessage(
      matchId,
      req.user,
      req.validated.body,
    );
    return res.status(201).json({ message: result.publicMessage });
  } catch (err) {
    return next(err);
  }
}

export async function getChatHistoryHandler(req, res, next) {
  try {
    const matchId = await resolveMatchId(req.validated.params.id);
    const history = await getChatHistory(matchId, req.validated.query);
    return res.status(200).json(history);
  } catch (err) {
    return next(err);
  }
}

export async function askMatchHandler(req, res, next) {
  try {
    const matchId = await resolveMatchId(req.validated.params.id);
    const result = await askMatchQuestion(
      matchId,
      req.user,
      req.validated.body,
    );
    return res.status(200).json({
      answer: result.answer,
      source: result.source,
    });
  } catch (err) {
    return next(err);
  }
}

export async function getCommentaryHandler(req, res, next) {
  try {
    const { matchId } = await resolveMatch(req.validated.params.id, undefined, {
      loadMatch: true,
    });
    const result = await getMatchCommentary(matchId, req.validated.query);
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

export async function getSummaryHandler(req, res, next) {
  try {
    const { matchId } = await resolveMatch(req.validated.params.id, undefined, {
      loadMatch: true,
    });
    const result = await getMatchInningsSummary(matchId, req.validated.query);
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

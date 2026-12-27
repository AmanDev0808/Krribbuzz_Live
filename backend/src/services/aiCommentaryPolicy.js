const LEGAL_DELIVERY_TYPES = new Set(['normal', 'bye', 'leg_bye']);

/**
 * Mirrors scoringEngine.js's authoritative over-completion rule:
 *   overCompleted = isLegal && nextBallInOver === 0
 *
 * When scoringEngine meta is available (normal delivery enqueue), meta.overCompleted
 * is used directly. When reconciling from persisted Ball documents, wides and no-balls
 * are excluded via isLegal so ballNumber === 6 on an illegal delivery never triggers.
 */
export function isOverCompletedDelivery({ ball, meta } = {}) {
  if (typeof meta?.overCompleted === 'boolean') {
    return meta.overCompleted;
  }

  const isLegal =
    typeof ball?.isLegal === 'boolean'
      ? ball.isLegal
      : LEGAL_DELIVERY_TYPES.has(ball?.deliveryType);

  return isLegal && Number(ball?.ballNumber) === 6;
}

/**
 * Pure policy determining whether a persisted delivery should enqueue a Gemini
 * commentary AIJob. Used consistently by matchService.js, aiJobWorker.js, and
 * aiJobReconciliation.js so intentionally skipped deliveries are never treated as
 * missing commentary.
 */
export function shouldGenerateAICommentary({
  ball,
  match,
  matchUpdate,
  meta,
  mode = 'selective',
} = {}) {
  if (mode === 'all') {
    return { generate: true, reasons: ['mode_all'] };
  }

  const reasons = [];

  if (ball?.wicket?.isWicket) {
    reasons.push('wicket');
  }

  if (ball?.batterRuns === 4 || ball?.batterRuns === 6) {
    reasons.push('boundary');
  }

  if (isOverCompletedDelivery({ ball, meta })) {
    reasons.push('over_completed');
  }

  if (meta?.inningsEnded === true) {
    reasons.push('innings_ended');
  }

  if (
    typeof match?.totalRuns === 'number' &&
    typeof matchUpdate?.totalRuns === 'number' &&
    matchUpdate.totalRuns > match.totalRuns &&
    Math.floor(match.totalRuns / 50) < Math.floor(matchUpdate.totalRuns / 50)
  ) {
    reasons.push('team_milestone');
  }

  return {
    generate: reasons.length > 0,
    reasons,
  };
}

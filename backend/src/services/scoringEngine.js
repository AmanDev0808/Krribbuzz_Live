import { DELIVERY_TYPES, WICKET_KINDS } from '../models/Ball.js';
import { AppError } from '../utils/AppError.js';

const VALID_WICKETS_BY_DELIVERY = Object.freeze({
  normal: new Set(WICKET_KINDS),
  wide: new Set(['stumped', 'run_out', 'hit_wicket']),
  no_ball: new Set(['run_out']),
  bye: new Set(['run_out']),
  leg_bye: new Set(['run_out']),
});

function invalidCombination(message) {
  return new AppError(message, 400, 'INVALID_SCORING_COMBINATION');
}

function validateMatchCanScore(matchState) {
  if (!matchState) {
    throw AppError.notFound('Match not found');
  }

  if (matchState.status !== 'live') {
    throw AppError.conflict(
      `Cannot record delivery when match status is '${matchState.status}'`,
      'MATCH_NOT_LIVE',
    );
  }

  if (!matchState.striker || !matchState.nonStriker) {
    throw AppError.conflict('Match must have active striker and non-striker', 'INVALID_MATCH_STATE');
  }

  if (matchState.wickets >= 10) {
    throw AppError.conflict('Innings has already ended (all wickets fallen)', 'INNINGS_ENDED');
  }

  if (matchState.legalBalls >= matchState.oversLimit * 6) {
    throw AppError.conflict('Innings has already ended (overs limit reached)', 'INNINGS_ENDED');
  }
}

function validateAndNormalizeDelivery(input, matchState) {
  if (!input || typeof input !== 'object') {
    throw invalidCombination('Delivery payload must be an object');
  }

  const bowler = typeof input.bowler === 'string' ? input.bowler.trim() : '';
  if (!bowler) {
    throw invalidCombination('bowler is required');
  }

  const deliveryType = input.deliveryType ?? 'normal';
  if (!DELIVERY_TYPES.includes(deliveryType)) {
    throw invalidCombination(`Invalid deliveryType '${deliveryType}'`);
  }

  const batterRuns = input.batterRuns ?? 0;
  const extraRuns = input.extraRuns ?? 0;
  const noBallExtraType = input.noBallExtraType ?? null;

  if (!Number.isInteger(batterRuns) || batterRuns < 0 || batterRuns > 6) {
    throw invalidCombination('batterRuns must be an integer between 0 and 6');
  }

  if (!Number.isInteger(extraRuns) || extraRuns < 0 || extraRuns > 6) {
    throw invalidCombination('extraRuns must be an integer between 0 and 6');
  }

  if (noBallExtraType !== null && deliveryType !== 'no_ball') {
    throw invalidCombination('noBallExtraType is only valid for no_ball deliveries');
  }

  if (
    noBallExtraType !== null &&
    noBallExtraType !== 'bye' &&
    noBallExtraType !== 'leg_bye'
  ) {
    throw invalidCombination("noBallExtraType must be 'bye' or 'leg_bye'");
  }

  if (deliveryType === 'normal' && extraRuns > 0) {
    throw invalidCombination('Normal deliveries cannot have extraRuns');
  }

  if (deliveryType === 'wide' && batterRuns > 0) {
    throw invalidCombination('Batter runs cannot be scored off a wide delivery');
  }

  if (deliveryType === 'no_ball' && batterRuns > 0 && extraRuns > 0) {
    throw invalidCombination('A no-ball cannot have both batterRuns and bye/leg-bye extraRuns');
  }

  if ((deliveryType === 'bye' || deliveryType === 'leg_bye') && batterRuns > 0) {
    throw invalidCombination(`Batter runs cannot be scored off a ${deliveryType} delivery`);
  }

  if ((deliveryType === 'bye' || deliveryType === 'leg_bye') && extraRuns < 1) {
    throw invalidCombination(`A ${deliveryType} delivery must have at least 1 extraRun`);
  }

  let wicket = null;
  if (input.wicket !== undefined && input.wicket !== null) {
    if (typeof input.wicket !== 'object') {
      throw invalidCombination('wicket must be an object');
    }

    const { kind } = input.wicket;
    if (!WICKET_KINDS.includes(kind)) {
      throw invalidCombination(`Invalid wicket kind '${kind}'`);
    }

    const allowedForType = VALID_WICKETS_BY_DELIVERY[deliveryType];
    if (!allowedForType.has(kind)) {
      throw invalidCombination(`Wicket kind '${kind}' cannot occur on a '${deliveryType}' delivery`);
    }

    if (kind !== 'run_out' && batterRuns > 0) {
      throw invalidCombination(`Batter runs cannot be scored on a '${kind}' dismissal`);
    }

    if (kind !== 'run_out' && extraRuns > 0) {
      throw invalidCombination(`Additional extra runs cannot be scored on a '${kind}' dismissal`);
    }

    const rawDismissed =
      typeof input.wicket.dismissedBatter === 'string'
        ? input.wicket.dismissedBatter.trim()
        : '';
    const dismissedBatter = rawDismissed || matchState.striker;

    if (kind !== 'run_out' && dismissedBatter !== matchState.striker) {
      throw invalidCombination(`Only the striker can be dismissed by '${kind}'`);
    }

    if (
      dismissedBatter !== matchState.striker &&
      dismissedBatter !== matchState.nonStriker
    ) {
      throw invalidCombination(
        `Dismissed batter '${dismissedBatter}' is not currently at the crease`,
      );
    }

    const rawNewBatter =
      typeof input.wicket.newBatter === 'string' ? input.wicket.newBatter.trim() : '';
    const newBatter = rawNewBatter || null;

    wicket = {
      kind,
      dismissedBatter,
      newBatter,
    };
  }

  return {
    bowler,
    deliveryType,
    batterRuns,
    extraRuns,
    noBallExtraType: noBallExtraType ?? 'bye',
    wicket,
  };
}

function computeRunsAndExtras(delivery) {
  const extras = {
    wide: 0,
    noBall: 0,
    bye: 0,
    legBye: 0,
    total: 0,
  };

  let crossedRuns = 0;

  switch (delivery.deliveryType) {
    case 'normal':
      crossedRuns = delivery.batterRuns;
      break;
    case 'wide':
      extras.wide = 1 + delivery.extraRuns;
      extras.total = extras.wide;
      crossedRuns = delivery.extraRuns;
      break;
    case 'no_ball':
      extras.noBall = 1;
      if (delivery.extraRuns > 0) {
        if (delivery.noBallExtraType === 'leg_bye') {
          extras.legBye = delivery.extraRuns;
        } else {
          extras.bye = delivery.extraRuns;
        }
      }
      extras.total = 1 + delivery.extraRuns;
      crossedRuns = delivery.batterRuns + delivery.extraRuns;
      break;
    case 'bye':
      extras.bye = delivery.extraRuns;
      extras.total = extras.bye;
      crossedRuns = delivery.extraRuns;
      break;
    case 'leg_bye':
      extras.legBye = delivery.extraRuns;
      extras.total = extras.legBye;
      crossedRuns = delivery.extraRuns;
      break;
    default:
      throw invalidCombination(`Unsupported deliveryType '${delivery.deliveryType}'`);
  }

  const totalRuns = delivery.batterRuns + extras.total;
  const isLegal =
    delivery.deliveryType === 'normal' ||
    delivery.deliveryType === 'bye' ||
    delivery.deliveryType === 'leg_bye';

  return {
    extras,
    totalRuns,
    isLegal,
    crossedRuns,
  };
}

function resolveWicketAndBatters({
  matchState,
  wicketInput,
  crossedRuns,
  overCompleted,
  inningsContinues,
  nextWickets,
}) {
  let nextStriker = matchState.striker;
  let nextNonStriker = matchState.nonStriker;

  if (!wicketInput) {
    if (crossedRuns % 2 === 1) {
      [nextStriker, nextNonStriker] = [nextNonStriker, nextStriker];
    }
    if (overCompleted && inningsContinues) {
      [nextStriker, nextNonStriker] = [nextNonStriker, nextStriker];
    }

    return {
      nextStriker,
      nextNonStriker,
      wicketRecord: {
        isWicket: false,
        kind: null,
        dismissedBatter: null,
        newBatter: null,
      },
    };
  }

  const { kind, dismissedBatter, newBatter } = wicketInput;
  const remainingBatter =
    dismissedBatter === matchState.striker ? matchState.nonStriker : matchState.striker;

  if (inningsContinues && !newBatter) {
    throw invalidCombination('newBatter is required when a wicket falls and the innings continues');
  }

  if (newBatter && (newBatter === remainingBatter || newBatter === dismissedBatter)) {
    throw invalidCombination(`newBatter '${newBatter}' is already at the crease`);
  }

  const replacement = nextWickets >= 10 ? null : newBatter;

  if (kind === 'run_out') {
    if (crossedRuns % 2 === 1) {
      [nextStriker, nextNonStriker] = [nextNonStriker, nextStriker];
    }
    if (dismissedBatter === nextStriker) {
      nextStriker = replacement;
    } else {
      nextNonStriker = replacement;
    }
  } else {
    // Bowled, caught, lbw, stumped, hit_wicket always dismiss the striker.
    nextStriker = replacement;
  }

  if (overCompleted && inningsContinues) {
    [nextStriker, nextNonStriker] = [nextNonStriker, nextStriker];
  }

  return {
    nextStriker,
    nextNonStriker,
    wicketRecord: {
      isWicket: true,
      kind,
      dismissedBatter,
      newBatter: replacement,
    },
  };
}

/**
 * Pure deterministic cricket scoring transition.
 * Computes the next Ball document payload and Match scoreboard update without touching any database.
 */
export function calculateNextDeliveryState(matchState, rawDeliveryInput, options = {}) {
  validateMatchCanScore(matchState);
  const delivery = validateAndNormalizeDelivery(rawDeliveryInput, matchState);

  const { extras, totalRuns, isLegal, crossedRuns } = computeRunsAndExtras(delivery);

  const deliveryOver = matchState.currentOver;
  const deliveryBallNumber = matchState.ballInOver + 1;

  const nextLegalBalls = matchState.legalBalls + (isLegal ? 1 : 0);
  const nextOver = Math.floor(nextLegalBalls / 6);
  const nextBallInOver = nextLegalBalls % 6;
  const overCompleted = isLegal && nextBallInOver === 0;

  const nextTotalRuns = matchState.totalRuns + totalRuns;
  const nextWickets = matchState.wickets + (delivery.wicket ? 1 : 0);

  const isAllOut = nextWickets >= 10;
  const isOversComplete = nextLegalBalls >= matchState.oversLimit * 6;
  const isTargetChased =
    matchState.currentInnings === 2 &&
    matchState.target !== null &&
    matchState.target !== undefined &&
    nextTotalRuns >= matchState.target;

  const inningsContinues = !isAllOut && !isOversComplete && !isTargetChased;

  const { nextStriker, nextNonStriker, wicketRecord } = resolveWicketAndBatters({
    matchState,
    wicketInput: delivery.wicket,
    crossedRuns,
    overCompleted,
    inningsContinues,
    nextWickets,
  });

  let nextStatus = matchState.status;
  let nextTarget = matchState.target ?? null;
  let nextFirstInnings = matchState.firstInnings ?? null;
  let nextWinner = matchState.winner ?? null;
  let nextResult = matchState.result ?? null;

  if (!inningsContinues) {
    if (matchState.currentInnings === 1) {
      nextStatus = 'innings_break';
      nextTarget = nextTotalRuns + 1;
      nextFirstInnings = {
        battingTeam: matchState.battingTeam,
        bowlingTeam: matchState.bowlingTeam,
        totalRuns: nextTotalRuns,
        wickets: nextWickets,
        legalBalls: nextLegalBalls,
      };
    } else {
      nextStatus = 'completed';
      if (isTargetChased) {
        const wicketsLeft = 10 - nextWickets;
        nextWinner = matchState.battingTeam;
        nextResult = `${matchState.battingTeam} won by ${wicketsLeft} wicket${wicketsLeft === 1 ? '' : 's'}`;
      } else if (nextTarget !== null && nextTarget !== undefined) {
        if (nextTotalRuns === nextTarget - 1) {
          nextWinner = null;
          nextResult = 'Match tied';
        } else {
          const margin = nextTarget - 1 - nextTotalRuns;
          nextWinner = matchState.bowlingTeam;
          nextResult = `${matchState.bowlingTeam} won by ${margin} run${margin === 1 ? '' : 's'}`;
        }
      } else {
        nextResult = 'Match completed';
      }
    }
  }

  const nextSeq = matchState.lastSeq + 1;
  const timestamp = options.timestamp instanceof Date ? options.timestamp : new Date();

  const ball = {
    matchId: matchState._id ?? matchState.id,
    cycleNumber: matchState.cycleNumber ?? 1,
    innings: matchState.currentInnings,
    seq: nextSeq,
    over: deliveryOver,
    ballNumber: deliveryBallNumber,
    batter: matchState.striker,
    nonStriker: matchState.nonStriker,
    bowler: delivery.bowler,
    batterRuns: delivery.batterRuns,
    extras,
    totalRuns,
    isLegal,
    deliveryType: delivery.deliveryType,
    wicket: wicketRecord,
    timestamp,
  };

  const matchUpdate = {
    totalRuns: nextTotalRuns,
    wickets: nextWickets,
    legalBalls: nextLegalBalls,
    currentOver: nextOver,
    ballInOver: nextBallInOver,
    striker: nextStriker,
    nonStriker: nextNonStriker,
    lastSeq: nextSeq,
    status: nextStatus,
    target: nextTarget,
    firstInnings: nextFirstInnings,
    winner: nextWinner,
    result: nextResult,
  };

  return {
    ball,
    matchUpdate,
    meta: {
      overCompleted,
      crossedRuns,
      inningsEnded: !inningsContinues,
    },
  };
}

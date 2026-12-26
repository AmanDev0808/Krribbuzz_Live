const TEAM_ROSTERS = Object.freeze({
  India: Object.freeze([
    'Rohit Sharma',
    'Shubman Gill',
    'Virat Kohli',
    'Suryakumar Yadav',
    'KL Rahul',
    'Hardik Pandya',
    'Ravindra Jadeja',
    'Axar Patel',
    'Kuldeep Yadav',
    'Jasprit Bumrah',
    'Mohammed Siraj',
  ]),
  Australia: Object.freeze([
    'Travis Head',
    'Mitchell Marsh',
    'Steve Smith',
    'Marnus Labuschagne',
    'Josh Inglis',
    'Glenn Maxwell',
    'Marcus Stoinis',
    'Pat Cummins',
    'Mitchell Starc',
    'Adam Zampa',
    'Josh Hazlewood',
  ]),
  England: Object.freeze([
    'Phil Salt',
    'Jos Buttler',
    'Will Jacks',
    'Harry Brook',
    'Liam Livingstone',
    'Jacob Bethell',
    'Sam Curran',
    'Jofra Archer',
    'Adil Rashid',
    'Mark Wood',
    'Reece Topley',
  ]),
});

const DEFAULT_BOWLERS = Object.freeze([
  'Mitchell Starc',
  'Pat Cummins',
  'Josh Hazlewood',
  'Adam Zampa',
  'Glenn Maxwell',
]);

const TEAM_OPENERS = Object.freeze({
  India: ['Rohit Sharma', 'Shubman Gill'],
  Australia: ['Travis Head', 'Mitchell Marsh'],
  England: ['Phil Salt', 'Jos Buttler'],
});

const TEAM_BOWLERS = Object.freeze({
  India: ['Jasprit Bumrah', 'Mohammed Siraj', 'Arshdeep Singh', 'Kuldeep Yadav', 'Ravindra Jadeja'],
  Australia: ['Mitchell Starc', 'Pat Cummins', 'Josh Hazlewood', 'Adam Zampa', 'Glenn Maxwell'],
  England: ['Jofra Archer', 'Mark Wood', 'Adil Rashid', 'Sam Curran', 'Chris Jordan'],
});

const DISMISSAL_KINDS = Object.freeze([
  'bowled',
  'caught',
  'lbw',
  'stumped',
  'hit_wicket',
  'run_out',
]);

function pickOpenersForTeam(teamName, fallbackPrefix) {
  if (teamName && TEAM_OPENERS[teamName]) {
    return {
      striker: TEAM_OPENERS[teamName][0],
      nonStriker: TEAM_OPENERS[teamName][1],
    };
  }
  const prefix = teamName || fallbackPrefix || 'Team';
  return {
    striker: `${prefix} Batter 1`,
    nonStriker: `${prefix} Batter 2`,
  };
}

function pickBowlerForOver(bowlingTeam, overIndex) {
  const pool =
    (bowlingTeam && TEAM_BOWLERS[bowlingTeam]) ||
    DEFAULT_BOWLERS.map((name, idx) =>
      bowlingTeam ? `${bowlingTeam} Bowler ${idx + 1}` : name,
    );
  return pool[overIndex % pool.length];
}

export function pickNextBatter(match, dismissedInInnings = []) {
  const used = new Set(
    [
      match?.striker,
      match?.nonStriker,
      ...(Array.isArray(match?.dismissedBatters) ? match.dismissedBatters : []),
      ...(dismissedInInnings instanceof Set || Array.isArray(dismissedInInnings)
        ? dismissedInInnings
        : []),
    ].filter(Boolean),
  );

  const battingTeam = match?.battingTeam;
  const teamRoster = battingTeam && TEAM_ROSTERS[battingTeam] ? TEAM_ROSTERS[battingTeam] : [];

  for (const name of teamRoster) {
    if (!used.has(name)) {
      return name;
    }
  }

  const prefix = battingTeam || 'Team';
  let index = (match?.wickets ?? 0) + 3;
  while (used.has(`${prefix} Batter ${index}`)) {
    index += 1;
  }
  return `${prefix} Batter ${index}`;
}

/**
 * Creates a plausible, valid cricket delivery generator compatible with Phase 3 scoringEngine.
 * Supports deterministic scripted sequences or seeded RNG injection for testing.
 */
export function createDeliveryGenerator(options = {}) {
  const rng = options.rng ?? Math.random;
  const scriptedDeliveries = Array.isArray(options.scriptedDeliveries)
    ? [...options.scriptedDeliveries]
    : null;
  let scriptIndex = 0;
  const dismissedByInnings = new Map();

  function getInningsKey(match) {
    const id = match?._id ? match._id.toString() : String(match?.id || 'default');
    return `${id}:${match?.cycleNumber ?? 1}:${match?.currentInnings ?? 1}:${match?.battingTeam ?? ''}`;
  }

  function getDismissedSet(match) {
    const key = getInningsKey(match);
    if ((match?.wickets ?? 0) === 0) {
      dismissedByInnings.set(key, new Set());
    }
    let set = dismissedByInnings.get(key);
    if (!set) {
      set = new Set();
      dismissedByInnings.set(key, set);
    }
    return set;
  }

  function getOpeners(battingTeam) {
    return pickOpenersForTeam(battingTeam, 'Team');
  }

  function generateDelivery(match) {
    if (scriptedDeliveries && scriptedDeliveries.length > 0) {
      const nextItem = scriptedDeliveries[scriptIndex % scriptedDeliveries.length];
      scriptIndex += 1;
      if (typeof nextItem === 'function') {
        return nextItem(match);
      }
      return { ...nextItem };
    }

    const bowler = pickBowlerForOver(match.bowlingTeam, match.currentOver ?? 0);
    const roll = rng();

    // ~5% wicket chance (avoiding wicket if scripted otherwise)
    if (roll < 0.05) {
      const kindIdx = Math.min(
        DISMISSAL_KINDS.length - 1,
        Math.floor(rng() * DISMISSAL_KINDS.length),
      );
      const kind = DISMISSAL_KINDS[kindIdx];
      const nextWickets = (match.wickets ?? 0) + 1;
      const inningsWillEndByOvers = (match.legalBalls ?? 0) + 1 >= (match.oversLimit ?? 20) * 6;
      const needsNewBatter = nextWickets < 10 && !inningsWillEndByOvers;
      const dismissedBatter =
        kind === 'run_out' && rng() < 0.35 ? match.nonStriker : match.striker;
      const dismissedSet = getDismissedSet(match);
      if (dismissedBatter) {
        dismissedSet.add(dismissedBatter);
      }

      return {
        bowler,
        deliveryType: 'normal',
        batterRuns: 0,
        extraRuns: 0,
        wicket: {
          kind,
          dismissedBatter,
          ...(needsNewBatter ? { newBatter: pickNextBatter(match, dismissedSet) } : {}),
        },
      };
    }

    // ~5% wide
    if (roll < 0.1) {
      const extraRuns = rng() < 0.15 ? 1 : 0;
      return {
        bowler,
        deliveryType: 'wide',
        batterRuns: 0,
        extraRuns,
      };
    }

    // ~3% no-ball
    if (roll < 0.13) {
      const batRoll = rng();
      if (batRoll < 0.35) {
        return {
          bowler,
          deliveryType: 'no_ball',
          batterRuns: 4,
          extraRuns: 0,
        };
      }
      if (batRoll < 0.65) {
        return {
          bowler,
          deliveryType: 'no_ball',
          batterRuns: 1,
          extraRuns: 0,
        };
      }
      return {
        bowler,
        deliveryType: 'no_ball',
        batterRuns: 0,
        extraRuns: 1,
        noBallExtraType: 'leg_bye',
      };
    }

    // ~4% bye / leg-bye
    if (roll < 0.17) {
      const deliveryType = rng() < 0.5 ? 'bye' : 'leg_bye';
      const extraRuns = rng() < 0.2 ? 4 : 1;
      return {
        bowler,
        deliveryType,
        batterRuns: 0,
        extraRuns,
      };
    }

    // Normal legal deliveries (dot, 1, 2, 3, 4, 6)
    const batOutcomeRoll = rng();
    let batterRuns = 0;
    if (batOutcomeRoll < 0.32) batterRuns = 0;
    else if (batOutcomeRoll < 0.65) batterRuns = 1;
    else if (batOutcomeRoll < 0.78) batterRuns = 2;
    else if (batOutcomeRoll < 0.82) batterRuns = 3;
    else if (batOutcomeRoll < 0.94) batterRuns = 4;
    else batterRuns = 6;

    return {
      bowler,
      deliveryType: 'normal',
      batterRuns,
      extraRuns: 0,
    };
  }

  return {
    generateDelivery,
    getOpeners,
  };
}

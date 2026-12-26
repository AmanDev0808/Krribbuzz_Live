import { getRedisClients } from '../config/redis.js';
import { Ball } from '../models/Ball.js';
import { Match } from '../models/Match.js';
import { AppError } from '../utils/AppError.js';
import { createDeliveryGenerator } from './deliveryGenerator.js';
import { createLeaderElection } from './leaderElection.js';
import {
  recordDelivery,
  registerMatchFencingToken,
  startNewDemoCycle,
  startSecondInnings,
} from './matchService.js';

const DEFAULT_DELIVERY_INTERVAL_MS = 2_500;
const DEFAULT_LEASE_DURATION_MS = 10_000;
const DEFAULT_RENEW_INTERVAL_MS = 3_000;

export function createSimulatorService(options = {}) {
  const instanceId = options.instanceId ?? 'instance-1';
  const configuredMatchId = options.matchId ?? null;
  const deliveryIntervalMs = options.deliveryIntervalMs ?? DEFAULT_DELIVERY_INTERVAL_MS;
  const leaseDurationMs = options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
  const renewIntervalMs = options.renewIntervalMs ?? DEFAULT_RENEW_INTERVAL_MS;
  const standbyRetryMs = options.standbyRetryMs ?? Math.min(renewIntervalMs, 1_000);

  if (renewIntervalMs >= leaseDurationMs) {
    throw new Error('renewIntervalMs must be shorter than leaseDurationMs');
  }

  const MatchModel = options.MatchModel ?? Match;
  const BallModel = options.BallModel ?? Ball;
  const getRedisClient = options.getRedisClient ?? (() => getRedisClients().pub);
  const deliveryGenerator = options.deliveryGenerator ?? createDeliveryGenerator();
  const recordDeliveryFn = options.recordDelivery ?? recordDelivery;
  const startSecondInningsFn = options.startSecondInnings ?? startSecondInnings;
  const startNewDemoCycleFn = options.startNewDemoCycle ?? startNewDemoCycle;
  const registerFencingTokenFn = options.registerMatchFencingToken ?? registerMatchFencingToken;
  const log =
    options.logger ??
    ((level, event, details = {}) => {
      const entry = JSON.stringify({
        component: 'SimulatorService',
        instanceId,
        event,
        ...details,
      });
      if (level === 'error') console.error(entry);
      else if (level === 'warn') console.warn(entry);
      else console.log(entry);
    });

  let running = false;
  let state = 'stopped'; // 'stopped' | 'standby' | 'leading'
  let targetMatchId = configuredMatchId ? String(configuredMatchId) : null;
  let leaderElection = null;
  let activeFencingToken = null;

  let standbyTimer = null;
  let renewTimer = null;
  let deliveryTimer = null;

  let acquirePromise = null;
  let renewPromise = null;
  let tickPromise = null;
  const hydratedDismissedByInnings = new Map();

  function getInningsKey(match) {
    const cycleNumber = match?.cycleNumber ?? 1;
    const innings = match?.currentInnings ?? 1;
    return `${targetMatchId}:${cycleNumber}:${innings}`;
  }

  async function hydrateDismissedBatters(match) {
    const key = getInningsKey(match);
    if ((match?.wickets ?? 0) === 0) {
      if (!hydratedDismissedByInnings.has(key)) {
        hydratedDismissedByInnings.set(key, []);
      }
      return hydratedDismissedByInnings.get(key);
    }

    if (hydratedDismissedByInnings.has(key)) {
      return hydratedDismissedByInnings.get(key);
    }

    const cycleNumber = match?.cycleNumber ?? 1;
    const innings = match?.currentInnings ?? 1;

    try {
      const query = BallModel.find({
        matchId: targetMatchId,
        cycleNumber,
        innings,
        'wicket.isWicket': true,
      });
      const wicketBalls = await (typeof query?.select === 'function'
        ? query.select('wicket.dismissedBatter').lean()
        : query);

      const dismissed = [
        ...new Set(
          (Array.isArray(wicketBalls) ? wicketBalls : [])
            .map((b) => b?.wicket?.dismissedBatter)
            .filter((name) => typeof name === 'string' && name.trim().length > 0),
        ),
      ];
      hydratedDismissedByInnings.set(key, dismissed);
      log('info', 'dismissed_batters_hydrated', {
        matchId: targetMatchId,
        cycleNumber,
        innings,
        count: dismissed.length,
      });
      return dismissed;
    } catch (err) {
      log('error', 'dismissed_batters_hydration_failed', {
        matchId: targetMatchId,
        cycleNumber,
        innings,
        error: err?.message || String(err),
      });
      return null;
    }
  }

  function clearTimers() {
    if (standbyTimer) {
      clearTimeout(standbyTimer);
      standbyTimer = null;
    }
    if (renewTimer) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
    if (deliveryTimer) {
      clearTimeout(deliveryTimer);
      deliveryTimer = null;
    }
  }

  async function resolveDemoMatchId() {
    if (targetMatchId) {
      const existing = await MatchModel.findById(targetMatchId).select('_id isDemo').lean();
      if (!existing) {
        throw new Error(`Configured simulator match '${targetMatchId}' was not found`);
      }
      if (existing.isDemo !== true) {
        await MatchModel.updateOne({ _id: targetMatchId }, { $set: { isDemo: true } });
      }
      return targetMatchId;
    }

    const existingDemo = await MatchModel.findOne({ isDemo: true })
      .sort({ createdAt: -1 })
      .select('_id')
      .lean();
    if (existingDemo) {
      targetMatchId = existingDemo._id.toString();
      return targetMatchId;
    }

    const openers = deliveryGenerator.getOpeners('India');
    const created = await MatchModel.create({
      teamA: 'India',
      teamB: 'Australia',
      oversLimit: 20,
      status: 'live',
      currentInnings: 1,
      battingTeam: 'India',
      bowlingTeam: 'Australia',
      striker: openers.striker,
      nonStriker: openers.nonStriker,
      cycleNumber: 1,
      fencingToken: 0,
      isDemo: true,
    });
    targetMatchId = created._id.toString();
    return targetMatchId;
  }

  function scheduleStandbyRetry() {
    if (!running || state !== 'standby' || standbyTimer) return;
    standbyTimer = setTimeout(() => {
      standbyTimer = null;
      void tryAcquireLeadership();
    }, standbyRetryMs);
    standbyTimer.unref?.();
  }

  function scheduleNextDelivery() {
    if (!running || state !== 'leading' || deliveryTimer) return;
    deliveryTimer = setTimeout(() => {
      deliveryTimer = null;
      void runDeliveryTick();
    }, deliveryIntervalMs);
    deliveryTimer.unref?.();
  }

  async function stepDown(reason, { releaseLease = false } = {}) {
    if (state === 'stopped' && !running) return;

    const wasLeading = state === 'leading';
    const prevToken = activeFencingToken;

    clearTimers();
    hydratedDismissedByInnings.clear();
    activeFencingToken = null;
    state = running ? 'standby' : 'stopped';

    if (wasLeading) {
      log('warn', 'leadership_lost', {
        matchId: targetMatchId,
        fencingToken: prevToken,
        reason,
      });
    }

    if (releaseLease && leaderElection) {
      await leaderElection.release().catch((err) => {
        log('warn', 'lease_release_failed', {
          matchId: targetMatchId,
          error: err?.message || String(err),
        });
      });
    }

    if (running) {
      scheduleStandbyRetry();
    }
  }

  async function renewLeadership() {
    if (!running || state !== 'leading' || !leaderElection) return false;
    if (renewPromise) return renewPromise;

    renewPromise = (async () => {
      try {
        const renewed = await leaderElection.renew();
        if (!renewed) {
          await stepDown('Lease expired or owned by another instance', { releaseLease: false });
          return false;
        }
        log('info', 'leadership_renewed', {
          matchId: targetMatchId,
          fencingToken: activeFencingToken,
        });
        return true;
      } catch (err) {
        log('error', 'redis_renewal_failure', {
          matchId: targetMatchId,
          error: err?.message || String(err),
        });
        await stepDown('Redis failure during lease renewal', { releaseLease: false });
        return false;
      } finally {
        renewPromise = null;
      }
    })();

    return renewPromise;
  }

  async function runDeliveryTick() {
    if (!running || state !== 'leading' || activeFencingToken === null) {
      return null;
    }
    if (tickPromise) {
      return tickPromise;
    }

    const tokenForTick = activeFencingToken;

    tickPromise = (async () => {
      try {
        let ownsLease = false;
        try {
          ownsLease = await leaderElection.isOwner();
        } catch (err) {
          log('error', 'redis_ownership_check_failed', {
            matchId: targetMatchId,
            error: err?.message || String(err),
          });
          await stepDown('Redis unreachable before write', { releaseLease: false });
          return null;
        }

        if (!ownsLease) {
          await stepDown('Lease ownership lost before write', { releaseLease: false });
          return null;
        }

        const match = await MatchModel.findById(targetMatchId);
        if (!match) {
          log('error', 'match_not_found', { matchId: targetMatchId });
          return null;
        }

        if (match.fencingToken !== tokenForTick) {
          await stepDown(
            `Stale fencing token detected (local=${tokenForTick}, db=${match.fencingToken})`,
            { releaseLease: false },
          );
          return null;
        }

        if (!running || state !== 'leading') {
          return null;
        }

        if (match.status === 'live') {
          const dismissedBatters = await hydrateDismissedBatters(match);
          if (dismissedBatters === null) {
            return null;
          }

          const deliveryInput = deliveryGenerator.generateDelivery({
            ...match.toObject({ transform: false }),
            dismissedBatters,
          });
          log('info', 'delivery_generated', {
            matchId: targetMatchId,
            cycleNumber: match.cycleNumber,
            deliveryType: deliveryInput.deliveryType,
            fencingToken: tokenForTick,
          });

          const result = await recordDeliveryFn(targetMatchId, deliveryInput, {
            fencingToken: tokenForTick,
          });

          if (result?.ball?.wicket?.isWicket && result.ball.wicket.dismissedBatter) {
            const key = getInningsKey(match);
            const current = hydratedDismissedByInnings.get(key) || [];
            if (!current.includes(result.ball.wicket.dismissedBatter)) {
              hydratedDismissedByInnings.set(key, [
                ...current,
                result.ball.wicket.dismissedBatter,
              ]);
            }
          }

          log('info', 'delivery_persisted', {
            matchId: targetMatchId,
            cycleNumber: result.match.cycleNumber,
            seq: result.ball.seq,
            totalRuns: result.match.totalRuns,
            wickets: result.match.wickets,
            overs: `${result.match.currentOver}.${result.match.ballInOver}`,
            fencingToken: tokenForTick,
          });
          return result;
        }

        if (match.status === 'innings_break') {
          const openers = deliveryGenerator.getOpeners(match.bowlingTeam);
          const updated = await startSecondInningsFn(targetMatchId, openers, {
            fencingToken: tokenForTick,
          });
          hydratedDismissedByInnings.clear();
          hydratedDismissedByInnings.set(getInningsKey(updated), []);
          log('info', 'second_innings_started', {
            matchId: targetMatchId,
            cycleNumber: updated.cycleNumber,
            battingTeam: updated.battingTeam,
            fencingToken: tokenForTick,
          });
          return { match: updated };
        }

        if (match.status === 'completed') {
          const openers = deliveryGenerator.getOpeners(match.teamA);
          const updated = await startNewDemoCycleFn(targetMatchId, openers, {
            fencingToken: tokenForTick,
          });
          hydratedDismissedByInnings.clear();
          hydratedDismissedByInnings.set(getInningsKey(updated), []);
          log('info', 'demo_cycle_started', {
            matchId: targetMatchId,
            cycleNumber: updated.cycleNumber,
            lastSeq: updated.lastSeq,
            fencingToken: tokenForTick,
          });
          return { match: updated };
        }

        return null;
      } catch (err) {
        if (err?.code === 'STALE_FENCING_TOKEN') {
          await stepDown('Database rejected stale fencing token', { releaseLease: false });
          return null;
        }
        log('error', 'delivery_tick_failed', {
          matchId: targetMatchId,
          code: err?.code,
          error: err?.message || String(err),
        });
        return null;
      } finally {
        tickPromise = null;
        if (running && state === 'leading') {
          scheduleNextDelivery();
        }
      }
    })();

    return tickPromise;
  }

  async function tryAcquireLeadership() {
    if (!running || state === 'leading' || !leaderElection) {
      return false;
    }
    if (acquirePromise) {
      return acquirePromise;
    }

    acquirePromise = (async () => {
      try {
        const currentMatch = await MatchModel.findById(targetMatchId)
          .select('fencingToken')
          .lean();
        const floor = currentMatch?.fencingToken ?? 0;

        const acquisition = await leaderElection.acquire(floor);
        if (!acquisition.acquired) {
          if (running && state === 'standby') {
            scheduleStandbyRetry();
          }
          return false;
        }

        log('info', 'leadership_acquired', {
          matchId: targetMatchId,
          fencingToken: acquisition.fencingToken,
        });

        let registeredMatch;
        try {
          registeredMatch = await registerFencingTokenFn(targetMatchId, {
            leaderId: instanceId,
            fencingToken: acquisition.fencingToken,
          });
        } catch (regErr) {
          log('warn', 'fencing_token_registration_failed', {
            matchId: targetMatchId,
            fencingToken: acquisition.fencingToken,
            error: regErr?.message || String(regErr),
          });
          await leaderElection.release().catch(() => {});
          if (running && state === 'standby') {
            scheduleStandbyRetry();
          }
          return false;
        }

        if (!running) {
          await leaderElection.release().catch(() => {});
          return false;
        }

        clearTimers();
        activeFencingToken = registeredMatch.fencingToken;
        state = 'leading';

        log('info', 'fencing_token_registered', {
          matchId: targetMatchId,
          fencingToken: activeFencingToken,
        });

        renewTimer = setInterval(() => {
          void renewLeadership();
        }, renewIntervalMs);
        renewTimer.unref?.();

        scheduleNextDelivery();
        return true;
      } catch (err) {
        log('error', 'leadership_acquisition_error', {
          matchId: targetMatchId,
          error: err?.message || String(err),
        });
        if (running && state === 'standby') {
          scheduleStandbyRetry();
        }
        return false;
      } finally {
        acquirePromise = null;
      }
    })();

    return acquirePromise;
  }

  async function start() {
    if (running) return;
    running = true;
    state = 'standby';

    try {
      const matchId = await resolveDemoMatchId();
      leaderElection = createLeaderElection({
        matchId,
        instanceId,
        leaseDurationMs,
        getRedisClient,
      });

      await tryAcquireLeadership();
    } catch (err) {
      running = false;
      state = 'stopped';
      clearTimers();
      throw err;
    }
  }

  async function stop() {
    const wasLeading = state === 'leading';
    running = false;
    clearTimers();

    await Promise.allSettled([acquirePromise, renewPromise, tickPromise].filter(Boolean));

    const released =
      wasLeading && leaderElection
        ? await leaderElection.release().catch(() => false)
        : false;

    state = 'stopped';
    activeFencingToken = null;

    log('info', 'simulator_shutdown', {
      matchId: targetMatchId,
      releasedLease: released,
    });
  }

  return {
    instanceId,
    start,
    stop,
    tryAcquireLeadership,
    renewLeadership,
    runDeliveryTick,
    stepDown,
    getStatus: () => ({
      instanceId,
      running,
      state,
      matchId: targetMatchId,
      fencingToken: activeFencingToken,
    }),
  };
}

const sharedManualGenerator = createDeliveryGenerator();

/**
 * Executes a single deterministic simulation step for `POST /api/matches/:id/simulate`
 * without starting a competing background simulator loop. If an active simulatorService
 * is already leading this match, delegates to its serialized `runDeliveryTick()`.
 */
export async function simulateSingleStep(matchId, deps = {}) {
  const simulatorService = deps.simulatorService ?? null;
  if (simulatorService) {
    const status = simulatorService.getStatus?.();
    if (status?.state === 'leading' && status?.matchId === matchId) {
      const result = await simulatorService.runDeliveryTick();
      if (result) {
        return result;
      }
    }
  }

  const MatchModel = deps.MatchModel ?? Match;
  const BallModel = deps.BallModel ?? Ball;
  const deliveryGenerator = deps.deliveryGenerator ?? sharedManualGenerator;
  const recordDeliveryFn = deps.recordDelivery ?? recordDelivery;
  const startSecondInningsFn = deps.startSecondInnings ?? startSecondInnings;
  const startNewDemoCycleFn = deps.startNewDemoCycle ?? startNewDemoCycle;

  const match = await MatchModel.findById(matchId);
  if (!match) {
    throw AppError.notFound('Match not found');
  }

  if (match.status === 'live') {
    let dismissedBatters = [];
    if ((match.wickets ?? 0) > 0) {
      const wicketBalls = await BallModel.find({
        matchId,
        cycleNumber: match.cycleNumber ?? 1,
        innings: match.currentInnings ?? 1,
        'wicket.isWicket': true,
      })
        .select('wicket.dismissedBatter')
        .lean();

      dismissedBatters = [
        ...new Set(
          wicketBalls
            .map((b) => b?.wicket?.dismissedBatter)
            .filter((name) => typeof name === 'string' && name.trim().length > 0),
        ),
      ];
    }

    const deliveryInput = deliveryGenerator.generateDelivery({
      ...match.toObject({ transform: false }),
      dismissedBatters,
    });

    const fencingOpts =
      typeof match.fencingToken === 'number' ? { fencingToken: match.fencingToken } : {};
    const result = await recordDeliveryFn(matchId, deliveryInput, fencingOpts);
    return {
      action: 'delivery_recorded',
      ball: result.ball,
      match: result.match,
    };
  }

  if (match.status === 'innings_break') {
    const openers = deliveryGenerator.getOpeners(match.bowlingTeam);
    const fencingOpts =
      typeof match.fencingToken === 'number' ? { fencingToken: match.fencingToken } : {};
    const updated = await startSecondInningsFn(matchId, openers, fencingOpts);
    return {
      action: 'second_innings_started',
      match: updated,
    };
  }

  if (match.status === 'completed') {
    if (!match.isDemo) {
      throw AppError.conflict(
        'Cannot simulate a completed non-demo match',
        'MATCH_COMPLETED',
      );
    }
    const openers = deliveryGenerator.getOpeners(match.teamA);
    const fencingOpts =
      typeof match.fencingToken === 'number' ? { fencingToken: match.fencingToken } : {};
    const updated = await startNewDemoCycleFn(matchId, openers, fencingOpts);
    return {
      action: 'demo_cycle_started',
      match: updated,
    };
  }

  throw AppError.conflict(`Cannot simulate match in status '${match.status}'`);
}

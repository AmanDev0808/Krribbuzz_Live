import { getRedisClients } from '../config/redis.js';
import { getMatchChannel, parseAndValidateEventMessage, parseMatchChannel } from './eventContracts.js';

const DEFAULT_MAX_SEEN_EVENT_IDS = 10_000;
const DEFAULT_MAX_SEEN_SEQS_PER_MATCH = 2_000;

export function createMatchSubscriptionManager(options = {}) {
  const getSubscriberClient = options.getSubscriberClient ?? (() => getRedisClients().sub);
  const defaultOnEvent = options.onEvent ?? null;
  const onInvalidEvent =
    options.onInvalidEvent ??
    ((err, _raw, channel) => {
      console.warn(`[SubscriptionManager] Ignored invalid event on ${channel}: ${err.message}`);
    });
  const onDuplicateEvent = options.onDuplicateEvent ?? null;
  const onHandlerError =
    options.onHandlerError ??
    ((err, event) => {
      console.error(
        `[SubscriptionManager] Handler failed for event ${event?.eventId}: ${err?.message || err}`,
      );
    });
  const deduplicate = options.deduplicate ?? true;
  const maxSeenEventIds = options.maxSeenEventIds ?? DEFAULT_MAX_SEEN_EVENT_IDS;
  const maxSeenSeqsPerMatch = options.maxSeenSeqsPerMatch ?? DEFAULT_MAX_SEEN_SEQS_PER_MATCH;

  const channelSubscriptions = new Map();
  const seenEventIds = new Set();
  const seenMatchSeqs = new Map();

  let attachedClient = null;
  let readyListener = null;
  let reconnectCount = 0;

  function getEventSeqKey(event) {
    if (event.eventType === 'CHAT_MESSAGE_CREATED' && event.payload?.messageId) {
      return `CHAT_MESSAGE_CREATED:${event.payload.messageId}`;
    }
    if (event.eventType === 'AI_INNINGS_SUMMARY_GENERATED' && event.payload) {
      return `AI_INNINGS_SUMMARY_GENERATED:${event.payload.cycleNumber}:${event.payload.innings}`;
    }
    return `${event.eventType}:${event.seq}`;
  }

  function markEventSeen(event) {
    if (!deduplicate) return;

    seenEventIds.add(event.eventId);
    while (seenEventIds.size > maxSeenEventIds) {
      const oldestId = seenEventIds.values().next().value;
      seenEventIds.delete(oldestId);
    }

    let matchSeqSet = seenMatchSeqs.get(event.matchId);
    if (!matchSeqSet) {
      matchSeqSet = new Set();
      seenMatchSeqs.set(event.matchId, matchSeqSet);
    }
    matchSeqSet.add(getEventSeqKey(event));
    while (matchSeqSet.size > maxSeenSeqsPerMatch) {
      const oldestSeq = matchSeqSet.values().next().value;
      matchSeqSet.delete(oldestSeq);
    }
  }

  function hasSeenEvent(event) {
    if (!event) return false;
    if (seenEventIds.has(event.eventId)) return true;
    const matchSeqSet = seenMatchSeqs.get(event.matchId);
    return Boolean(matchSeqSet?.has(getEventSeqKey(event)));
  }

  function detachReadyListener() {
    if (attachedClient && readyListener && typeof attachedClient.off === 'function') {
      attachedClient.off('ready', readyListener);
    } else if (attachedClient && readyListener && typeof attachedClient.removeListener === 'function') {
      attachedClient.removeListener('ready', readyListener);
    }
    attachedClient = null;
    readyListener = null;
  }

  function attachReadyListener(subClient) {
    if (!subClient || attachedClient === subClient || typeof subClient.on !== 'function') {
      return;
    }
    detachReadyListener();

    let sawInitialReady = Boolean(subClient.isReady);
    readyListener = () => {
      if (sawInitialReady) {
        reconnectCount += 1;
      } else {
        sawInitialReady = true;
      }
    };
    attachedClient = subClient;
    subClient.on('ready', readyListener);
  }

  async function handleIncomingMessage(channel, rawMessage) {
    const validation = parseAndValidateEventMessage(rawMessage);
    if (!validation.valid) {
      onInvalidEvent(validation.error, rawMessage, channel);
      return { accepted: false, reason: 'invalid' };
    }

    const { event } = validation;
    const expectedMatchId = parseMatchChannel(channel);
    if (expectedMatchId && event.matchId !== expectedMatchId) {
      onInvalidEvent(
        new Error(`Channel matchId (${expectedMatchId}) does not match event.matchId (${event.matchId})`),
        rawMessage,
        channel,
      );
      return { accepted: false, reason: 'channel_mismatch' };
    }

    if (deduplicate && hasSeenEvent(event)) {
      onDuplicateEvent?.(event, channel);
      return { accepted: false, reason: 'duplicate', event };
    }

    markEventSeen(event);

    const entry = channelSubscriptions.get(channel);
    const handlers = entry ? [...entry.handlers] : [];

    for (const handler of handlers) {
      try {
        await handler(event, { channel });
      } catch (err) {
        onHandlerError(err, event);
      }
    }

    if (typeof defaultOnEvent === 'function') {
      try {
        await defaultOnEvent(event, { channel });
      } catch (err) {
        onHandlerError(err, event);
      }
    }

    return { accepted: true, event };
  }

  async function subscribe(matchId, handler = null) {
    const normalizedId = String(matchId || '').trim();
    if (!/^[a-fA-F0-9]{24}$/.test(normalizedId)) {
      throw new Error('Invalid matchId for subscription');
    }

    const channel = getMatchChannel(normalizedId);
    let entry = channelSubscriptions.get(channel);

    if (entry) {
      if (typeof handler === 'function') {
        entry.handlers.add(handler);
      }
      return channel;
    }

    const subClient = getSubscriberClient();
    if (!subClient || typeof subClient.subscribe !== 'function') {
      throw new Error('Redis subscriber client is unavailable');
    }

    attachReadyListener(subClient);

    const handlers = new Set();
    if (typeof handler === 'function') {
      handlers.add(handler);
    }

    const redisListener = (rawMessage, receivedChannel) => {
      void handleIncomingMessage(receivedChannel || channel, rawMessage);
    };

    entry = {
      matchId: normalizedId,
      channel,
      handlers,
      redisListener,
    };

    channelSubscriptions.set(channel, entry);

    try {
      await subClient.subscribe(channel, redisListener);
    } catch (err) {
      channelSubscriptions.delete(channel);
      throw err;
    }

    return channel;
  }

  async function unsubscribe(matchId, handler = null) {
    const channel = getMatchChannel(String(matchId || '').trim());
    const entry = channelSubscriptions.get(channel);
    if (!entry) return false;

    if (typeof handler === 'function') {
      entry.handlers.delete(handler);
      if (entry.handlers.size > 0) {
        return false;
      }
    }

    channelSubscriptions.delete(channel);

    const subClient = getSubscriberClient();
    if (subClient && subClient.isOpen !== false && typeof subClient.unsubscribe === 'function') {
      await subClient.unsubscribe(channel, entry.redisListener).catch(() => {});
    }

    return true;
  }

  async function resubscribeAll(overrideSubClient = null) {
    const subClient = overrideSubClient ?? getSubscriberClient();
    if (!subClient || typeof subClient.subscribe !== 'function') {
      throw new Error('Redis subscriber client is unavailable');
    }

    attachReadyListener(subClient);

    for (const [channel, entry] of channelSubscriptions.entries()) {
      await subClient.subscribe(channel, entry.redisListener);
    }
  }

  async function shutdown() {
    const entries = [...channelSubscriptions.entries()];
    channelSubscriptions.clear();

    const subClient = getSubscriberClient();
    for (const [channel, entry] of entries) {
      if (subClient && subClient.isOpen !== false && typeof subClient.unsubscribe === 'function') {
        await subClient.unsubscribe(channel, entry.redisListener).catch(() => {});
      }
    }

    detachReadyListener();
  }

  return {
    subscribe,
    unsubscribe,
    resubscribeAll,
    shutdown,
    handleIncomingMessage,
    hasSeenEvent,
    clearSeenCache: () => {
      seenEventIds.clear();
      seenMatchSeqs.clear();
    },
    getActiveChannels: () => [...channelSubscriptions.keys()],
    getStats: () => ({
      activeChannels: channelSubscriptions.size,
      seenEventCount: seenEventIds.size,
      reconnectCount,
    }),
  };
}

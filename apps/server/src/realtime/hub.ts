import type { BallDto } from '../modules/matches/matches.service.js';

export type BallListener = (ball: BallDto) => void;

export interface RealtimeSubscription {
  activate(lastSeq: number): void;
  unsubscribe(): void;
}

export interface RealtimeHub {
  subscribe(matchId: string, listener: BallListener): RealtimeSubscription;
  publishBall(matchId: string, ball: BallDto): void;
  close(): void;
}

interface Subscriber {
  listener: BallListener;
  active: boolean;
  closed: boolean;
  lastDeliveredSeq: number;
  buffer: BallDto[];
}

class HubSubscription implements RealtimeSubscription {
  readonly #subscriber: Subscriber;
  readonly #remove: () => void;

  constructor(subscriber: Subscriber, remove: () => void) {
    this.#subscriber = subscriber;
    this.#remove = remove;
  }

  activate(lastSeq: number): void {
    const subscriber = this.#subscriber;

    if (subscriber.closed || subscriber.active) {
      return;
    }

    subscriber.active = true;
    subscriber.lastDeliveredSeq = lastSeq;

    const buffered = subscriber.buffer
      .filter((ball) => ball.seq > lastSeq)
      .sort((left, right) => left.seq - right.seq);
    subscriber.buffer = [];

    for (const ball of buffered) {
      if (subscriber.closed) {
        break;
      }
      if (ball.seq <= subscriber.lastDeliveredSeq) {
        continue;
      }
      subscriber.lastDeliveredSeq = ball.seq;
      subscriber.listener(ball);
    }
  }

  unsubscribe(): void {
    if (this.#subscriber.closed) {
      return;
    }
    this.#subscriber.closed = true;
    this.#subscriber.buffer = [];
    this.#remove();
  }
}

export function createRealtimeHub(): RealtimeHub {
  const subscribersByMatch = new Map<string, Set<Subscriber>>();

  function removeSubscriber(matchId: string, subscriber: Subscriber): void {
    const subscribers = subscribersByMatch.get(matchId);
    if (!subscribers) {
      return;
    }
    subscribers.delete(subscriber);
    if (subscribers.size === 0) {
      subscribersByMatch.delete(matchId);
    }
  }

  return {
    subscribe(matchId: string, listener: BallListener): RealtimeSubscription {
      const subscriber: Subscriber = {
        listener,
        active: false,
        closed: false,
        lastDeliveredSeq: 0,
        buffer: [],
      };

      let subscribers = subscribersByMatch.get(matchId);
      if (!subscribers) {
        subscribers = new Set<Subscriber>();
        subscribersByMatch.set(matchId, subscribers);
      }
      subscribers.add(subscriber);

      return new HubSubscription(subscriber, () => removeSubscriber(matchId, subscriber));
    },

    publishBall(matchId: string, ball: BallDto): void {
      const subscribers = subscribersByMatch.get(matchId);
      if (!subscribers) {
        return;
      }

      for (const subscriber of subscribers) {
        if (subscriber.closed) {
          continue;
        }

        if (!subscriber.active) {
          subscriber.buffer.push(ball);
          continue;
        }

        if (ball.seq <= subscriber.lastDeliveredSeq) {
          continue;
        }

        subscriber.lastDeliveredSeq = ball.seq;
        subscriber.listener(ball);
      }
    },

    close(): void {
      for (const subscribers of subscribersByMatch.values()) {
        for (const subscriber of subscribers) {
          subscriber.closed = true;
          subscriber.buffer = [];
        }
      }
      subscribersByMatch.clear();
    },
  };
}

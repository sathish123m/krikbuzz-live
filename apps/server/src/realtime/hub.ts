import type { BallDto } from '../modules/matches/matches.service.js';
import type { ChatMessageDto } from '../modules/chat/chat.service.js';
import type { CommentaryDto } from '../modules/analysis/commentary.service.js';

export type BallListener = (ball: BallDto) => void;
export type ChatListener = (message: ChatMessageDto) => void;
export type CommentaryListener = (commentary: CommentaryDto) => void;

export interface RealtimeSubscription {
  activate(lastSeq: number): void;
  unsubscribe(): void;
}

export interface RealtimeHub {
  subscribe(
    matchId: string,
    listener: BallListener,
    chatListener?: ChatListener,
    commentaryListener?: CommentaryListener,
  ): RealtimeSubscription;
  publishBall(matchId: string, ball: BallDto): void;
  publishChat(matchId: string, message: ChatMessageDto): void;
  publishCommentary(matchId: string, commentary: CommentaryDto): void;
  close(): void | Promise<void>;
}

interface Subscriber {
  listener: BallListener;
  chatListener?: ChatListener;
  commentaryListener?: CommentaryListener;
  active: boolean;
  closed: boolean;
  lastDeliveredSeq: number;
  buffer: BallDto[];
  chatBuffer: ChatMessageDto[];
  commentaryBuffer: CommentaryDto[];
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
    const bufferedChat = subscriber.chatBuffer;
    const bufferedCommentary = subscriber.commentaryBuffer;
    subscriber.buffer = [];
    subscriber.chatBuffer = [];
    subscriber.commentaryBuffer = [];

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

    if (subscriber.closed) {
      return;
    }

    if (subscriber.chatListener !== undefined) {
      for (const message of bufferedChat) {
        if (subscriber.closed) {
          break;
        }
        subscriber.chatListener(message);
      }
    }

    if (subscriber.closed || subscriber.commentaryListener === undefined) {
      return;
    }

    for (const commentary of bufferedCommentary) {
      if (subscriber.closed) {
        break;
      }
      subscriber.commentaryListener(commentary);
    }
  }

  unsubscribe(): void {
    if (this.#subscriber.closed) {
      return;
    }
    this.#subscriber.closed = true;
    this.#subscriber.buffer = [];
    this.#subscriber.chatBuffer = [];
    this.#subscriber.commentaryBuffer = [];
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
    subscribe(
      matchId: string,
      listener: BallListener,
      chatListener?: ChatListener,
      commentaryListener?: CommentaryListener,
    ): RealtimeSubscription {
      const subscriber: Subscriber = {
        listener,
        chatListener,
        commentaryListener,
        active: false,
        closed: false,
        lastDeliveredSeq: 0,
        buffer: [],
        chatBuffer: [],
        commentaryBuffer: [],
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

    publishChat(matchId: string, message: ChatMessageDto): void {
      const subscribers = subscribersByMatch.get(matchId);
      if (!subscribers) {
        return;
      }

      for (const subscriber of subscribers) {
        if (subscriber.closed || subscriber.chatListener === undefined) {
          continue;
        }

        if (!subscriber.active) {
          subscriber.chatBuffer.push(message);
          continue;
        }

        subscriber.chatListener(message);
      }
    },

    publishCommentary(matchId: string, commentary: CommentaryDto): void {
      const subscribers = subscribersByMatch.get(matchId);
      if (!subscribers) {
        return;
      }

      for (const subscriber of subscribers) {
        if (subscriber.closed || subscriber.commentaryListener === undefined) {
          continue;
        }

        if (!subscriber.active) {
          subscriber.commentaryBuffer.push(commentary);
          continue;
        }

        subscriber.commentaryListener(commentary);
      }
    },

    close(): void {
      for (const subscribers of subscribersByMatch.values()) {
        for (const subscriber of subscribers) {
          subscriber.closed = true;
          subscriber.buffer = [];
          subscriber.chatBuffer = [];
          subscriber.commentaryBuffer = [];
        }
      }
      subscribersByMatch.clear();
    },
  };
}

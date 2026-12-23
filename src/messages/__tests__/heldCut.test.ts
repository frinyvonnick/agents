import { describe, expect, it } from '@jest/globals';
import { HumanMessage, AIMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import type * as t from '@/types';
import { createPruneMessages, findHeldCutIndex } from '@/messages/prune';
import { Providers } from '@/common';

const TOKENS_PER_MESSAGE = 100;
const MAX_TOKENS = 2_000;
const FLOOR_RATIO = 0.6;
const tokenCounter: t.TokenCounter = () => TOKENS_PER_MESSAGE;

function conversation(turns: number): BaseMessage[] {
  const messages: BaseMessage[] = [];
  for (let i = 0; i < turns; i++) {
    messages.push(
      new HumanMessage(`question ${i}`),
      new AIMessage(`answer ${i}`)
    );
  }
  messages.push(new HumanMessage('latest'));
  return messages;
}

function countMap(messages: BaseMessage[]): Record<string, number> {
  const indexTokenCountMap: Record<string, number> = {};
  for (let i = 0; i < messages.length; i++) {
    indexTokenCountMap[i] = TOKENS_PER_MESSAGE;
  }
  return indexTokenCountMap;
}

function createPruner(
  messages: BaseMessage[],
  options: { pruneFloorRatio?: number; heldCutIndex?: number } = {}
): ReturnType<typeof createPruneMessages> {
  return createPruneMessages({
    startIndex: messages.length,
    provider: Providers.OPENAI,
    tokenCounter,
    maxTokens: MAX_TOKENS,
    reserveRatio: 0,
    indexTokenCountMap: countMap(messages),
    ...options,
  });
}

/** Appends one exchange: the reply and the next question. */
function grow(messages: BaseMessage[], step: number): BaseMessage[] {
  return [
    ...messages,
    new AIMessage(`reply ${step}`),
    new HumanMessage(`follow-up ${step}`),
  ];
}

describe('held prune cut', () => {
  it('cuts down to the floor, then keeps the same first message until the budget is reached again', () => {
    let messages = conversation(30);
    const prune = createPruner(messages, { pruneFloorRatio: FLOOR_RATIO });
    const first = prune({ messages });
    expect(first.context.length * TOKENS_PER_MESSAGE).toBeLessThanOrEqual(
      MAX_TOKENS * FLOOR_RATIO
    );
    const start = first.context[0];

    /** Room for (2 000 − 1 200) / 200 = 4 more exchanges before the budget. */
    for (let step = 0; step < 3; step++) {
      messages = grow(messages, step);
      const next = prune({ messages });
      expect(next.context[0]).toBe(start);
      expect(next.context.at(-1)?.content).toBe(`follow-up ${step}`);
      expect(next.heldCutIndex).toBe(first.heldCutIndex);
    }

    for (let step = 3; step < 8; step++) messages = grow(messages, step);
    const recut = prune({ messages });
    expect(recut.context[0]).not.toBe(start);
    expect(recut.heldCutIndex).toBeGreaterThan(first.heldCutIndex ?? 0);
  });

  it('keeps the cut across a rebuilt pruner seeded with the held index', () => {
    let messages = conversation(30);
    const first = createPruner(messages, { pruneFloorRatio: FLOOR_RATIO })({
      messages,
    });
    messages = grow(messages, 0);
    const rebuilt = createPruner(messages, {
      pruneFloorRatio: FLOOR_RATIO,
      heldCutIndex: first.heldCutIndex,
    })({ messages });
    expect(rebuilt.context[0]).toBe(first.context[0]);
  });

  it('recomputes the cut at every call without a floor ratio', () => {
    let messages = conversation(30);
    const prune = createPruner(messages);
    const first = prune({ messages });
    messages = grow(messages, 0);
    expect(prune({ messages }).context[0]).not.toBe(first.context[0]);
  });
});

describe('findHeldCutIndex', () => {
  const messages = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, {}];

  it('finds the held message by its id, for the same summary', () => {
    expect(
      findHeldCutIndex(messages, { messageId: 'c', summaryVersion: 2 }, 2)
    ).toBe(2);
  });

  it('holds nothing for another summary, a missing id or a message of another list', () => {
    expect(
      findHeldCutIndex(messages, { messageId: 'c', summaryVersion: 1 }, 2)
    ).toBeUndefined();
    expect(
      findHeldCutIndex(messages, { summaryVersion: 2 }, 2)
    ).toBeUndefined();
    expect(
      findHeldCutIndex(messages, { messageId: 'z', summaryVersion: 2 }, 2)
    ).toBeUndefined();
    expect(findHeldCutIndex(messages, undefined, 2)).toBeUndefined();
  });

  it('holds nothing at the first message: no cut to hold', () => {
    expect(
      findHeldCutIndex(messages, { messageId: 'a', summaryVersion: 2 }, 2)
    ).toBeUndefined();
  });
});

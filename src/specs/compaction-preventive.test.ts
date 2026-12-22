import { HumanMessage } from '@langchain/core/messages';
import {
  turns,
  TRIGGER,
  SUMMARY_TEXT,
  firstNonSystem,
  startToolLoopServer,
  runCompactingAgent,
} from '@/specs/helpers/compactionRun';

describe('compaction before pruning', () => {
  it('summarizes before any pruned request, from the prefix of the request before it, then keeps the new start', async () => {
    /** 7 200 tokens of history: under the trigger (8 000), it crosses it after a few steps,
     *  long before the pruning budget (9 500). */
    const provider = await startToolLoopServer(30);
    try {
      const history = [
        ...turns(9, 4_000),
        new HumanMessage('question 9 '.padEnd(1_000, 'q')),
      ];
      await runCompactingAgent(provider.baseURL, 'preventive', history, {
        trigger: TRIGGER,
      });
      const summaryIndex = provider.requests.findIndex(
        (request) => request.isSummary
      );
      expect(summaryIndex).toBeGreaterThan(0);

      /** No request before the summary dropped the oldest question. */
      for (const request of provider.requests.slice(0, summaryIndex)) {
        expect(firstNonSystem(request)).toBe('question 0 qqq');
      }

      /** The summary request starts with the request before it: the server reads it from cache. */
      const previous = provider.requests[summaryIndex - 1].messages;
      expect(
        provider.requests[summaryIndex].messages.slice(0, previous.length)
      ).toEqual(previous);

      /** Then the summary and the recent turns, and five steps that keep that start. */
      const after = provider.requests.slice(summaryIndex + 1, summaryIndex + 7);
      expect(after).toHaveLength(6);
      expect(after.every((request) => !request.isSummary)).toBe(true);
      expect(JSON.stringify(after[0].messages)).toContain(SUMMARY_TEXT);
      expect(JSON.stringify(after[0].messages)).not.toContain('question 0 q');
      for (let index = 1; index < after.length; index++) {
        expect(
          after[index].messages.slice(0, after[index - 1].messages.length)
        ).toEqual(after[index - 1].messages);
      }
    } finally {
      provider.server.close();
    }
  });
});

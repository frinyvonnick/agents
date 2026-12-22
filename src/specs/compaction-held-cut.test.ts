import { HumanMessage } from '@langchain/core/messages';
import {
  turns,
  firstNonSystem,
  startToolLoopServer,
  runCompactingAgent,
  refuseSummaryBeforeSend,
} from '@/specs/helpers/compactionRun';

describe('held prune cut', () => {
  it('keeps the cut still when the summary fails', async () => {
    const provider = await startToolLoopServer(30);
    try {
      /** 8 900 tokens of small turns: a few steps push it over the pruning budget (9 500). */
      const history = [
        ...turns(88, 500),
        new HumanMessage('question 88 '.padEnd(1_000, 'q')),
      ];
      await runCompactingAgent(provider.baseURL, 'failing-summary', history, {
        parameters: { callbacks: [refuseSummaryBeforeSend] },
      });
      const starts = provider.requests
        .filter((request) => !request.isSummary)
        .map(firstNonSystem);
      const firstCut = starts.findIndex((start) => start !== 'question 0 qqq');
      expect(firstCut).toBeGreaterThan(0);
      /** After the first cut, every request starts at the same message. */
      const afterCut = starts.slice(firstCut);
      expect(afterCut.length).toBeGreaterThanOrEqual(10);
      expect(new Set(afterCut).size).toBe(1);
    } finally {
      provider.server.close();
    }
  });
});

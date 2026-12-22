import { HumanMessage } from '@langchain/core/messages';
import {
  turns,
  firstNonSystem,
  startToolLoopServer,
  runCompactingAgent,
} from '@/specs/helpers/compactionRun';

/** A callback that refuses the summarization call before it leaves, as a content filter would. */
export const refuseSummaryBeforeSend = {
  name: 'refuse-summary-before-send',
  raiseError: true,
  awaitHandlers: true,
  handleChatModelStart(): void {
    throw new Error('refused before send');
  },
};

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

import { HumanMessage } from '@langchain/core/messages';
import {
  turns,
  TRIGGER,
  startToolLoopServer,
  runCompactingAgent,
  refuseSummaryBeforeSend,
} from '@/specs/helpers/compactionRun';

describe('summary exits without a summary', () => {
  it('says at warn why each failed summary kept the history, and when the per-run cap is reached', async () => {
    const provider = await startToolLoopServer(30);
    try {
      const history = [
        ...turns(88, 500),
        new HumanMessage('question 88 '.padEnd(1_000, 'q')),
      ];
      const logs = await runCompactingAgent(
        provider.baseURL,
        'failing-summary-logs',
        history,
        { parameters: { callbacks: [refuseSummaryBeforeSend] } }
      );
      const exits = logs.filter(
        (log) =>
          log.level === 'warn' &&
          /keeping history unchanged/.test(log.message ?? '')
      );
      expect(exits.length).toBeGreaterThan(0);
      for (const exit of exits) {
        expect(exit.data?.errorCode).toEqual(expect.any(String));
      }
      expect(logs).toContainEqual(
        expect.objectContaining({
          level: 'warn',
          scope: 'graph',
          data: expect.objectContaining({ errorCode: 'exhausted' }),
        })
      );
    } finally {
      provider.server.close();
    }
  });

  it('says at warn why it did not summarize when the recent turns cover everything', async () => {
    const provider = await startToolLoopServer(0);
    try {
      const logs = await runCompactingAgent(
        provider.baseURL,
        'nothing-to-summarize',
        [new HumanMessage('question 0 '.padEnd(85_000, 'q'))],
        { trigger: TRIGGER }
      );
      expect(
        provider.requests.filter((request) => request.isSummary)
      ).toHaveLength(0);
      expect(logs).toContainEqual(
        expect.objectContaining({
          level: 'warn',
          scope: 'summarize',
          data: expect.objectContaining({ errorCode: 'nothing_to_summarize' }),
        })
      );
    } finally {
      provider.server.close();
    }
  });
});

import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import {
  turns,
  TRIGGER,
  SUMMARY_TEXT,
  startToolLoopServer,
  runCompactingAgent,
  STEP_RESULT_CHARACTERS,
} from '@/specs/helpers/compactionRun';

describe('compaction of a long last turn', () => {
  it('summarizes the old part of a very long last turn', async () => {
    const provider = await startToolLoopServer(0);
    try {
      /** One short earlier turn, then a last turn of 150 tool calls (8 400 tokens). */
      const longTurn: BaseMessage[] = [
        new HumanMessage('question 1 '.padEnd(500, 'q')),
      ];
      for (let index = 0; index < 150; index++) {
        longTurn.push(
          new AIMessage({
            content: `call ${index} `.padEnd(100, 'c'),
            tool_calls: [{ id: `call_${index}`, name: 'probe', args: {} }],
          }),
          new ToolMessage({
            content: `result ${index} `.padEnd(STEP_RESULT_CHARACTERS, 'r'),
            tool_call_id: `call_${index}`,
            name: 'probe',
          })
        );
      }
      const history = [...turns(1, 500), ...longTurn];
      await runCompactingAgent(provider.baseURL, 'long-turn', history, {
        trigger: TRIGGER,
      });
      const summaryIndex = provider.requests.findIndex(
        (request) => request.isSummary
      );
      expect(summaryIndex).toBeGreaterThanOrEqual(0);
      const after = provider.requests[summaryIndex + 1];
      expect(JSON.stringify(after.messages)).toContain(SUMMARY_TEXT);
      /** The summarized part reaches into the last turn: its first tool results left. */
      expect(JSON.stringify(after.messages)).not.toContain('result 0 r');
      expect(after.messages.length).toBeLessThan(history.length / 2);
    } finally {
      provider.server.close();
    }
  });
});

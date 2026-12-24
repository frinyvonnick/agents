import { AIMessage } from '@langchain/core/messages';
import {
  withToolDeadline,
  TIME_LIMIT_TOOL_RESULT,
  startFinalAnswerClock,
  resetFinalAnswerTurn,
  resolveFinalAnswerInstruction,
} from '@/snotra/finalAnswerAtLimit';

describe('final-answer-at-limit clock (fork snotra)', () => {
  const agentContext = {};
  const config = { metadata: { langgraph_step: 1 }, recursionLimit: 100 };

  it('restarts the time limit at each new turn of the same child graph', () => {
    const graph = {};
    startFinalAnswerClock(graph, 100, 0);
    expect(resolveFinalAnswerInstruction(graph, agentContext, config, 150)).not.toBeNull();
    resetFinalAnswerTurn(graph, 500);
    expect(resolveFinalAnswerInstruction(graph, agentContext, config, 550)).toBeNull();
    expect(resolveFinalAnswerInstruction(graph, agentContext, config, 600)).not.toBeNull();
  });

  it('keeps the deadline when the same execution is resumed', () => {
    const graph = {};
    startFinalAnswerClock(graph, 100, 0);
    startFinalAnswerClock(graph, 100, 90);
    expect(resolveFinalAnswerInstruction(graph, agentContext, config, 120)).not.toBeNull();
  });

  it('leaves a graph without a time limit alone at a new turn', () => {
    const graph = {};
    resetFinalAnswerTurn(graph, 500);
    expect(resolveFinalAnswerInstruction(graph, agentContext, config, 10_000)).toBeNull();
  });

  it('does not start a tool once the deadline has passed', async () => {
    const graph = {};
    startFinalAnswerClock(graph, 10, Date.now() - 1_000);
    const invoke = jest.fn(async () => ({ messages: [] }));
    const node = withToolDeadline(graph, { invoke });
    const state = {
      messages: [new AIMessage({ content: '', tool_calls: [{ id: 'call_1', name: 'probe', args: {} }] })],
    };
    const result = (await (node as (s: typeof state) => Promise<unknown>)(state)) as {
      messages: { content: unknown }[];
    };
    expect(invoke).not.toHaveBeenCalled();
    expect(result.messages.map((message) => message.content)).toEqual([TIME_LIMIT_TOOL_RESULT]);
  });
});

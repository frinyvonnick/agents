import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { tool } from '@langchain/core/tools';
import { HumanMessage, ToolMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import type * as t from '@/types';
import { Constants, Providers } from '@/common';
import {
  DEFAULT_FINAL_ANSWER_INSTRUCTION,
  FINAL_ANSWER_WITHOUT_TEXT,
} from '@/snotra/finalAnswerAtLimit';
import { Run } from '@/run';

const PARENT_INSTRUCTIONS = 'You are a supervisor.';
const CHILD_INSTRUCTIONS = 'You are a researcher.';
const PARTIAL_ANSWER = 'Partial answer: two sources read, the third is missing.';
const PARENT_ANSWER = 'Parent done.';

type ScriptedRequest = {
  messages: { role: string; content: unknown }[];
  hasTools: boolean;
  fromChild: boolean;
  /** The client closed the request before its answer was sent. */
  cut: boolean;
};

const textOf = (content: unknown): string =>
  typeof content === 'string' ? content : JSON.stringify(content);

/** How the scripted model answers a request that offers no tools. */
type ToollessReply = 'text' | 'text-and-tool-call' | 'tool-call-only' | 'raw-tool-call-text';

const RAW_TOOL_CALL_TEXT = '<tool_call>{"name": "probe", "arguments": {}}</tool_call>';

/**
 * A local OpenAI-compatible server that stands for a model which never stops calling tools: it
 * answers with text only when the request carries no tools, unless `toollessReply` makes it
 * misbehave there too. The parent delegates once, then answers from the subagent's result.
 * `childDelayMs` delays the child's answers to requests that offer tools: a slow generation.
 */
function startScriptedServer({
  toollessReply = 'text',
  childDelayMs = 0,
}: { toollessReply?: ToollessReply; childDelayMs?: number } = {}): Promise<{
  server: http.Server;
  baseURL: string;
  requests: ScriptedRequest[];
}> {
  const requests: ScriptedRequest[] = [];
  let toolCallIndex = 0;
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const parsed = JSON.parse(body) as {
        messages: ScriptedRequest['messages'];
        tools?: unknown[];
      };
      const hasTools = (parsed.tools?.length ?? 0) > 0;
      const fromChild = textOf(parsed.messages[0]?.content).includes(CHILD_INSTRUCTIONS);
      const recorded: ScriptedRequest = {
        messages: parsed.messages,
        hasTools,
        fromChild,
        cut: false,
      };
      requests.push(recorded);
      response.on('close', () => {
        if (!response.writableFinished) {
          recorded.cut = true;
        }
      });
      const parentHasResult = parsed.messages.some((message) => message.role === 'tool');
      const toolCall = (name: string, args: string): Record<string, unknown> => ({
        id: `call_${++toolCallIndex}`,
        type: 'function',
        function: { name, arguments: args },
      });
      let message: Record<string, unknown>;
      if (!hasTools && fromChild && toollessReply === 'text-and-tool-call') {
        message = {
          role: 'assistant',
          content: PARTIAL_ANSWER,
          tool_calls: [toolCall('probe', '{}')],
        };
      } else if (!hasTools && fromChild && toollessReply === 'tool-call-only') {
        message = { role: 'assistant', content: '', tool_calls: [toolCall('probe', '{}')] };
      } else if (!hasTools && fromChild && toollessReply === 'raw-tool-call-text') {
        message = { role: 'assistant', content: RAW_TOOL_CALL_TEXT };
      } else if (!hasTools) {
        message = { role: 'assistant', content: fromChild ? PARTIAL_ANSWER : PARENT_ANSWER };
      } else if (!fromChild && parentHasResult) {
        message = { role: 'assistant', content: PARENT_ANSWER };
      } else {
        const id = `call_${++toolCallIndex}`;
        const call = fromChild
          ? { name: 'probe', arguments: '{}' }
          : {
            name: Constants.SUBAGENT,
            arguments: JSON.stringify({ description: 'Research it.', subagent_type: 'researcher' }),
          };
        message = {
          role: 'assistant',
          content: '',
          tool_calls: [{ id, type: 'function', function: call }],
        };
      }
      const delayMs = fromChild && hasTools ? childDelayMs : 0;
      const send = (): void => {
        if (response.destroyed) {
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            id: `scripted_${requests.length}`,
            object: 'chat.completion',
            created: 1,
            model: 'scripted',
            choices: [
              {
                index: 0,
                message,
                finish_reason: message.tool_calls != null ? 'tool_calls' : 'stop',
              },
            ],
          })
        );
      };
      setTimeout(send, delayMs);
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        server,
        requests,
        baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      })
    )
  );
}

let probeRuns = 0;

const probe = (delayMs: number): t.GenericTool =>
  tool(
    async () => {
      probeRuns++;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return 'a probe result';
    },
    { name: 'probe', description: 'Reads one more source.', schema: z.object({}) }
  ) as unknown as t.GenericTool;

const agentInputs = (
  baseURL: string,
  agentId: string,
  instructions: string,
  extra: Partial<t.AgentInputs>
): t.AgentInputs =>
  ({
    agentId,
    provider: Providers.OPENAI,
    clientOptions: {
      model: 'scripted',
      apiKey: 'test-key',
      streaming: false,
      configuration: { baseURL },
    },
    instructions,
    maxContextTokens: 100_000,
    ...extra,
  }) as t.AgentInputs;

async function runAgent(
  agent: t.AgentInputs,
  runId: string,
  recursionLimit: number
): Promise<BaseMessage[]> {
  const run = await Run.create({
    runId,
    skipCleanup: true,
    graphConfig: { type: 'standard', agents: [agent] },
  } as never);
  await run.processStream({ messages: [new HumanMessage('Find it.')] }, {
    configurable: { thread_id: runId },
    version: 'v2',
    recursionLimit,
  } as never);
  return run.getRunMessages() ?? [];
}

const lastText = (messages: BaseMessage[]): string =>
  textOf(messages[messages.length - 1]?.content);

describe('final answer at the step limit (fork snotra)', () => {
  jest.setTimeout(30_000);

  let provider: Awaited<ReturnType<typeof startScriptedServer>>;
  const restartServer = async (
    options: Parameters<typeof startScriptedServer>[0]
  ): Promise<void> => {
    provider.server.close();
    provider = await startScriptedServer(options);
  };
  beforeEach(async () => {
    probeRuns = 0;
    provider = await startScriptedServer();
  });
  afterEach(() => {
    provider.server.closeAllConnections();
    provider.server.close();
  });

  it.each([4, 5, 6, 7, 9, 12])(
    'answers without tools on its last step instead of failing (recursion limit %i)',
    async (recursionLimit) => {
      const messages = await runAgent(
        agentInputs(provider.baseURL, 'researcher', CHILD_INSTRUCTIONS, {
          tools: [probe(0)],
          finalAnswerAtLimit: {},
        }),
        `final-answer-${recursionLimit}`,
        recursionLimit
      );
      expect(lastText(messages)).toBe(PARTIAL_ANSWER);
      const last = provider.requests[provider.requests.length - 1];
      expect(last.hasTools).toBe(false);
      expect(textOf(last.messages[last.messages.length - 1].content)).toContain(
        DEFAULT_FINAL_ANSWER_INSTRUCTION
      );
      expect(provider.requests.slice(0, -1).every((request) => request.hasTools)).toBe(true);
    }
  );

  it('keeps the upstream failure when the setting is not set', async () => {
    await expect(
      runAgent(
        agentInputs(provider.baseURL, 'researcher', CHILD_INSTRUCTIONS, { tools: [probe(0)] }),
        'final-answer-off',
        6
      )
    ).rejects.toThrow(/Recursion limit of 6 reached/);
    expect(provider.requests.every((request) => request.hasTools)).toBe(true);
  });

  const subagentResult = (messages: BaseMessage[]): string =>
    textOf(
      messages.find(
        (message): message is ToolMessage =>
          message instanceof ToolMessage && message.name === Constants.SUBAGENT
      )?.content
    );

  const parentWith = (subagent: Partial<t.SubagentConfig>, child: Partial<t.AgentInputs>) =>
    agentInputs(provider.baseURL, 'parent', PARENT_INSTRUCTIONS, {
      subagentConfigs: [
        {
          type: 'researcher',
          name: 'Researcher',
          description: 'Researches a question.',
          ...subagent,
          agentInputs: agentInputs(provider.baseURL, 'researcher', CHILD_INSTRUCTIONS, child),
        },
      ],
    });

  it('hands the parent the subagent text when the subagent reaches its turn limit', async () => {
    const messages = await runAgent(
      parentWith({ maxTurns: 3 }, { tools: [probe(0)], finalAnswerAtLimit: {} }),
      'final-answer-subagent',
      50
    );
    expect(subagentResult(messages)).toContain(PARTIAL_ANSWER);
    expect(subagentResult(messages)).not.toContain('Recursion limit');
    expect(lastText(messages)).toBe(PARENT_ANSWER);
  });

  it('makes a subagent past its time limit answer without tools', async () => {
    const messages = await runAgent(
      parentWith({ maxTurns: 50, timeLimitMs: 150 }, { tools: [probe(40)] }),
      'final-answer-time-limit',
      50
    );
    expect(subagentResult(messages)).toContain(PARTIAL_ANSWER);
    const childRequests = provider.requests.filter((request) => request.fromChild);
    expect(childRequests[childRequests.length - 1].hasTools).toBe(false);
    expect(childRequests.length).toBeLessThan(15);
  });

  const toolOfferingRequests = (): number =>
    provider.requests.filter((request) => request.hasTools).length;

  it('ends on the text when the model still asks for a tool on its last step', async () => {
    await restartServer({ toollessReply: 'text-and-tool-call' });
    const messages = await runAgent(
      agentInputs(provider.baseURL, 'researcher', CHILD_INSTRUCTIONS, {
        tools: [probe(0)],
        finalAnswerAtLimit: {},
      }),
      'final-answer-stray-call',
      6
    );
    expect(lastText(messages)).toBe(PARTIAL_ANSWER);
    expect((messages[messages.length - 1] as { tool_calls?: unknown[] }).tool_calls ?? []).toEqual(
      []
    );
    expect(probeRuns).toBe(toolOfferingRequests());
  });

  it('says there is no final answer when the last step asks for a tool and writes no text', async () => {
    await restartServer({ toollessReply: 'tool-call-only' });
    const messages = await runAgent(
      agentInputs(provider.baseURL, 'researcher', CHILD_INSTRUCTIONS, {
        tools: [probe(0)],
        finalAnswerAtLimit: {},
      }),
      'final-answer-call-only',
      6
    );
    expect(lastText(messages)).toBe(FINAL_ANSWER_WITHOUT_TEXT);
    expect(probeRuns).toBe(toolOfferingRequests());
  });

  it('keeps a raw tool call written as text, without running it', async () => {
    await restartServer({ toollessReply: 'raw-tool-call-text' });
    const messages = await runAgent(
      agentInputs(provider.baseURL, 'researcher', CHILD_INSTRUCTIONS, {
        tools: [probe(0)],
        finalAnswerAtLimit: {},
      }),
      'final-answer-raw-call',
      6
    );
    expect(lastText(messages)).toBe(RAW_TOOL_CALL_TEXT);
    expect(probeRuns).toBe(toolOfferingRequests());
  });

  it('a subagent past its time limit with a stray tool call hands the parent its text', async () => {
    await restartServer({ toollessReply: 'text-and-tool-call' });
    const messages = await runAgent(
      parentWith({ maxTurns: 10, timeLimitMs: 50 }, { tools: [probe(40)] }),
      'final-answer-time-stray',
      50
    );
    expect(subagentResult(messages)).toContain(PARTIAL_ANSWER);
    expect(subagentResult(messages)).not.toContain('Recursion limit');
  });

  it('cuts a tool still running when the time limit passes', async () => {
    const startedAt = Date.now();
    const messages = await runAgent(
      parentWith({ maxTurns: 10, timeLimitMs: 300 }, { tools: [probe(3_000)] }),
      'final-answer-slow-tool',
      50
    );
    expect(subagentResult(messages)).toContain(PARTIAL_ANSWER);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    const childRequests = provider.requests.filter((request) => request.fromChild);
    const lastChild = childRequests[childRequests.length - 1];
    expect(lastChild.hasTools).toBe(false);
    expect(JSON.stringify(lastChild.messages)).toContain('time limit');
  });

  it('cuts a model generation still running when the time limit passes', async () => {
    await restartServer({ childDelayMs: 3_000 });
    const startedAt = Date.now();
    const messages = await runAgent(
      parentWith({ maxTurns: 10, timeLimitMs: 300 }, { tools: [probe(0)] }),
      'final-answer-slow-model',
      50
    );
    expect(subagentResult(messages)).toContain(PARTIAL_ANSWER);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it.each([0, -5, Number.NaN, 1.5, Number.POSITIVE_INFINITY])(
    'refuses a time limit of %p with a clear error',
    async (timeLimitMs) => {
      const messages = await runAgent(
        parentWith({ maxTurns: 3, timeLimitMs }, { tools: [probe(0)] }),
        `final-answer-bad-limit-${String(timeLimitMs)}`,
        50
      );
      expect(subagentResult(messages)).toContain(
        'timeLimitMs must be a positive whole number of milliseconds'
      );
      expect(provider.requests.some((request) => request.fromChild)).toBe(false);
    }
  );

  it('sends each model call past the deadline once, without cutting it', async () => {
    const messages = await runAgent(
      parentWith({ maxTurns: 10, timeLimitMs: 50 }, { tools: [probe(200)] }),
      'final-answer-no-cut-request',
      50
    );
    expect(subagentResult(messages)).toContain(PARTIAL_ANSWER);
    const childRequests = provider.requests.filter((request) => request.fromChild);
    expect(childRequests.map((request) => request.cut)).toEqual([false, false]);
    expect(childRequests.map((request) => request.hasTools)).toEqual([true, false]);
  });

});

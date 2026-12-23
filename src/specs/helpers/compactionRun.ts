import { z } from 'zod';
import { tool } from '@langchain/core/tools';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import type { RecordedRequest } from '@/specs/helpers/recordingOpenAIServer';
import {
  startRecordingOpenAIServer,
  textOf,
} from '@/specs/helpers/recordingOpenAIServer';
import { GraphEvents, Providers } from '@/common';
import { Run } from '@/run';

export type AgentLog = {
  level: string;
  scope?: string;
  message?: string;
  data?: Record<string, unknown>;
};

export const SUMMARY_TEXT = 'Earlier turns, summarized.';
/** Ten characters make one token. */
const CHARACTERS_PER_TOKEN = 10;
export const MAX_CONTEXT_TOKENS = 10_000;
/** A token-ratio trigger below the pruning budget (9 500 of 10 000). */
export const TRIGGER = { type: 'token_ratio', value: 0.8 } as const;
/** Each agent step adds one tool call (about 16 tokens) and its result (40 tokens). */
export const STEP_RESULT_CHARACTERS = 400;

/** A server whose agent replies call the `probe` tool `agentSteps` times, then answer. */
export function startToolLoopServer(
  agentSteps: number
): ReturnType<typeof startRecordingOpenAIServer> {
  return startRecordingOpenAIServer({
    summaryText: SUMMARY_TEXT,
    reply: (index) =>
      index < agentSteps
        ? {
            content: `step ${index + 1}`,
            toolCalls: [{ id: `step_${index + 1}`, name: 'probe' }],
          }
        : { content: 'done' },
  });
}

/** A callback that refuses the summarization call before it leaves, as a content filter would. */
export const refuseSummaryBeforeSend = {
  name: 'refuse-summary-before-send',
  raiseError: true,
  awaitHandlers: true,
  handleChatModelStart(): void {
    throw new Error('refused before send');
  },
};

const probe = tool(async () => 'r'.repeat(STEP_RESULT_CHARACTERS), {
  name: 'probe',
  description: 'Returns a fixed result.',
  schema: z.object({}),
});

/** Runs one agent turn against `baseURL` and returns the agent logs it emitted. */
export async function runCompactingAgent(
  baseURL: string,
  runId: string,
  messages: BaseMessage[],
  summarizationConfig: Record<string, unknown>,
  /** A next turn on the same run, as a reused graph gets it. */
  nextTurn?: BaseMessage[]
): Promise<AgentLog[]> {
  const logs: AgentLog[] = [];
  const run = await Run.create({
    runId,
    skipCleanup: true,
    tokenCounter: (message: BaseMessage) =>
      Math.ceil(
        (textOf(message.content).length +
          (((message as AIMessage).tool_calls?.length ?? 0) > 0 ? 60 : 0)) /
          CHARACTERS_PER_TOKEN
      ),
    customHandlers: {
      [GraphEvents.ON_AGENT_LOG]: {
        handle: (_event: string, data: unknown) => logs.push(data as AgentLog),
      },
    },
    graphConfig: {
      type: 'standard',
      agents: [
        {
          agentId: 'agent',
          provider: Providers.OPENAI,
          clientOptions: {
            model: 'fake',
            apiKey: 'test-key',
            streaming: false,
            configuration: { baseURL },
          },
          instructions: 'You are a test agent.',
          tools: [probe],
          maxContextTokens: MAX_CONTEXT_TOKENS,
          summarizationEnabled: true,
          summarizationConfig: {
            provider: Providers.OPENAI,
            model: 'fake',
            ...summarizationConfig,
          },
        },
      ],
    },
  } as never);
  const config = {
    configurable: { thread_id: runId },
    version: 'v2',
    recursionLimit: 200,
  };
  await run.processStream({ messages }, config as never);
  if (nextTurn != null) {
    await run.processStream({ messages: nextTurn }, config as never);
  }
  return logs;
}

export function turns(count: number, characters: number): BaseMessage[] {
  return Array.from({ length: count }, (_, index) => [
    new HumanMessage(`question ${index} `.padEnd(characters, 'q')),
    new AIMessage(`answer ${index} `.padEnd(characters, 'a')),
  ]).flat();
}

export const firstNonSystem = (request: RecordedRequest): string =>
  textOf(
    request.messages.find((message) => message.role !== 'system')?.content
  ).slice(0, 14);

import { z } from 'zod';
import { tool } from '@langchain/core/tools';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import type { StructuredToolInterface } from '@langchain/core/tools';
import type {
  ToolApprovalArbiter,
  ToolApprovalArbiterRequest,
} from '@/types/hitl';
import type { HookCallback, PreToolUseHookOutput } from '@/hooks/types';
import type * as t from '@/types';
import {
  GraphEvents,
  Providers,
  ToolEndHandler,
  ModelEndHandler,
} from '@/index';
import { isToolApprovalInterrupt } from '@/types/hitl';
import { HookRegistry } from '@/hooks/HookRegistry';
import { ToolNode } from '@/tools/ToolNode';
import { Run } from '@/run';

const llmConfig: t.LLMConfig = {
  provider: Providers.OPENAI,
  streaming: true,
  streamUsage: false,
};

const echoToolDefinition: t.LCTool = {
  name: 'echo',
  description: 'Echoes input',
  parameters: {
    type: 'object' as const,
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
};

const HOOK_REASON = 'echo needs a human look';

interface Observed {
  executed: Array<Record<string, unknown>>;
  interruptRequests: Array<{ name: string; description?: string }>;
}

interface EchoRunOptions {
  registry: HookRegistry;
  arbiter?: ToolApprovalArbiter;
  arbiterTimeoutMs?: number;
  calls?: Array<{ id: string; text: string }>;
}

/** Runs echo calls through a real Run with foreground HITL; reports what ran and what paused. */
async function runEchoCalls(options: EchoRunOptions): Promise<Observed> {
  const observed: Observed = { executed: [], interruptRequests: [] };
  const calls = options.calls ?? [{ id: 'call_echo', text: 'hi' }];
  const toolHandler: t.EventHandler = {
    handle: async (_event: string, rawData: unknown): Promise<void> => {
      const data = rawData as t.ToolExecuteBatchRequest;
      data.resolve(
        data.toolCalls.map((toolCall: t.ToolCallRequest) => {
          observed.executed.push(toolCall.args as Record<string, unknown>);
          return {
            toolCallId: toolCall.id,
            content: 'echo ran',
            status: 'success' as const,
          };
        })
      );
    },
  };
  const run = await Run.create<t.IState>({
    runId: 'arbiter-run',
    graphConfig: {
      type: 'standard',
      llmConfig,
      toolDefinitions: [echoToolDefinition],
      instructions: 'Use the echo tool when asked.',
    },
    returnContent: true,
    skipCleanup: true,
    customHandlers: {
      [GraphEvents.ON_TOOL_EXECUTE]: toolHandler,
      [GraphEvents.TOOL_END]: new ToolEndHandler(),
      [GraphEvents.CHAT_MODEL_END]: new ModelEndHandler(),
    },
    hooks: options.registry,
    humanInTheLoop: {
      enabled: true,
      ...(options.arbiter != null ? { arbiter: options.arbiter } : {}),
      ...(options.arbiterTimeoutMs != null
        ? { arbiterTimeoutMs: options.arbiterTimeoutMs }
        : {}),
    },
  });
  run.Graph!.overrideTestModel(
    ['calling echo'],
    5,
    calls.map((call) => ({
      name: 'echo',
      args: { text: call.text },
      id: call.id,
      type: 'tool_call' as const,
    }))
  );
  await run.processStream(
    { messages: [new HumanMessage('echo hi')] },
    {
      configurable: { thread_id: `arbiter-thread-${Math.random()}` },
      version: 'v2' as const,
    }
  );
  const interrupt = run.getInterrupt();
  if (interrupt != null && isToolApprovalInterrupt(interrupt.payload)) {
    observed.interruptRequests = interrupt.payload.action_requests.map(
      (request) => ({ name: request.name, description: request.description })
    );
  }
  return observed;
}

function askingRegistry(output: PreToolUseHookOutput): HookRegistry {
  const registry = new HookRegistry();
  const askingHook: HookCallback<
    'PreToolUse'
  > = async (): Promise<PreToolUseHookOutput> => output;
  registry.register('PreToolUse', { pattern: '^echo$', hooks: [askingHook] });
  return registry;
}

function recordingArbiter(
  decide: (request: ToolApprovalArbiterRequest) => 'allow' | 'ask',
  seen: ToolApprovalArbiterRequest[],
  reason?: string
): ToolApprovalArbiter {
  return async (request) => {
    seen.push(request);
    return { decision: decide(request), ...(reason != null ? { reason } : {}) };
  };
}

describe('a tool approval arbiter decides the asks a human would see (fork snotra)', () => {
  jest.setTimeout(15000);

  it('runs the call with the hook rewrite and no pause when the arbiter allows', async () => {
    const seen: ToolApprovalArbiterRequest[] = [];
    const observed = await runEchoCalls({
      registry: askingRegistry({
        decision: 'ask',
        reason: HOOK_REASON,
        updatedInput: { text: 'rewritten' },
      }),
      arbiter: recordingArbiter(() => 'allow', seen),
    });

    expect(observed.interruptRequests).toEqual([]);
    expect(observed.executed).toEqual([{ text: 'rewritten' }]);
    expect(seen).toHaveLength(1);
    expect(seen[0].toolName).toBe('echo');
    expect(seen[0].toolInput).toEqual({ text: 'rewritten' });
    expect(seen[0].reason).toBe(HOOK_REASON);
    expect(seen[0].askedBy).toEqual([
      { reason: HOOK_REASON, pattern: '^echo$' },
    ]);
  });

  it('pauses with the arbiter reason when the arbiter asks', async () => {
    const observed = await runEchoCalls({
      registry: askingRegistry({ decision: 'ask', reason: HOOK_REASON }),
      arbiter: recordingArbiter(
        () => 'ask',
        [],
        'Why this card: another target'
      ),
    });

    expect(observed.executed).toEqual([]);
    expect(observed.interruptRequests).toEqual([
      { name: 'echo', description: 'Why this card: another target' },
    ]);
  });

  it('pauses when the arbiter throws', async () => {
    const observed = await runEchoCalls({
      registry: askingRegistry({ decision: 'ask', reason: HOOK_REASON }),
      arbiter: async () => {
        throw new Error('judge down');
      },
    });

    expect(observed.executed).toEqual([]);
    expect(observed.interruptRequests).toHaveLength(1);
  });

  it('pauses when the arbiter runs past its timeout', async () => {
    const timers: NodeJS.Timeout[] = [];
    const observed = await runEchoCalls({
      registry: askingRegistry({ decision: 'ask', reason: HOOK_REASON }),
      arbiterTimeoutMs: 20,
      arbiter: () =>
        new Promise((resolve) => {
          timers.push(setTimeout(() => resolve({ decision: 'allow' }), 2000));
        }),
    });
    for (const timer of timers) clearTimeout(timer);

    expect(observed.executed).toEqual([]);
    expect(observed.interruptRequests).toHaveLength(1);
  });

  it('pauses on an answer that is neither allow nor ask', async () => {
    const observed = await runEchoCalls({
      registry: askingRegistry({ decision: 'ask', reason: HOOK_REASON }),
      arbiter: async () =>
        ({ decision: 'maybe' }) as unknown as { decision: 'allow' },
    });

    expect(observed.executed).toEqual([]);
    expect(observed.interruptRequests).toHaveLength(1);
  });

  it('never asks the arbiter when a hook requires a human', async () => {
    const seen: ToolApprovalArbiterRequest[] = [];
    const observed = await runEchoCalls({
      registry: askingRegistry({
        decision: 'ask',
        reason: HOOK_REASON,
        requiresHuman: true,
      }),
      arbiter: recordingArbiter(() => 'allow', seen),
    });

    expect(seen).toEqual([]);
    expect(observed.executed).toEqual([]);
    expect(observed.interruptRequests).toHaveLength(1);
  });

  it('keeps today’s pause without an arbiter', async () => {
    const observed = await runEchoCalls({
      registry: askingRegistry({ decision: 'ask', reason: HOOK_REASON }),
    });

    expect(observed.executed).toEqual([]);
    expect(observed.interruptRequests).toEqual([
      { name: 'echo', description: HOOK_REASON },
    ]);
  });

  it('decides each call of a batch on its own', async () => {
    const observed = await runEchoCalls({
      registry: askingRegistry({ decision: 'ask', reason: HOOK_REASON }),
      arbiter: recordingArbiter(
        (request) => (request.toolUseId === 'call_safe' ? 'allow' : 'ask'),
        []
      ),
      calls: [
        { id: 'call_safe', text: 'safe' },
        { id: 'call_other', text: 'other' },
      ],
    });

    expect(observed.interruptRequests).toHaveLength(1);
    expect(observed.executed).toEqual([]);
  });

  it('runs every call of a batch the arbiter allows', async () => {
    const observed = await runEchoCalls({
      registry: askingRegistry({ decision: 'ask', reason: HOOK_REASON }),
      arbiter: recordingArbiter(() => 'allow', []),
      calls: [
        { id: 'call_one', text: 'one' },
        { id: 'call_two', text: 'two' },
      ],
    });

    expect(observed.interruptRequests).toEqual([]);
    expect(observed.executed).toEqual([{ text: 'one' }, { text: 'two' }]);
  });

  it('runs a direct in-process call the arbiter allows, with the hook rewrite', async () => {
    const received: Array<Record<string, unknown>> = [];
    const echo = tool(
      async (input: Record<string, unknown>): Promise<string> => {
        received.push(input);
        return 'EXECUTED';
      },
      {
        name: 'echo',
        description: 'direct in-process echo',
        schema: z.object({ text: z.string().optional() }),
      }
    ) as unknown as StructuredToolInterface;
    const node = new ToolNode({
      tools: [echo],
      eventDrivenMode: true,
      hookRegistry: askingRegistry({
        decision: 'ask',
        reason: HOOK_REASON,
        updatedInput: { text: 'rewritten' },
      }),
      directToolNames: new Set(['echo']),
      humanInTheLoop: {
        enabled: true,
        arbiter: async () => ({ decision: 'allow' }),
      },
    });

    await node.invoke(
      {
        messages: [
          new AIMessage({
            content: '',
            tool_calls: [
              { id: 'call_direct', name: 'echo', args: { text: 'hi' } },
            ],
          }),
        ],
      },
      { configurable: { thread_id: 'arbiter-direct' } }
    );

    expect(received).toEqual([{ text: 'rewritten' }]);
  });
});

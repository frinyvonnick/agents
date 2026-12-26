import { z } from 'zod';
import { tool } from '@langchain/core/tools';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import type { ToolMessage } from '@langchain/core/messages';
import type { StructuredToolInterface } from '@langchain/core/tools';
import type {
  HookCallback,
  RunStartHookOutput,
  PreToolUseHookOutput,
} from '@/hooks/types';
import type * as t from '@/types';
import {
  GraphEvents,
  Providers,
  ToolEndHandler,
  ModelEndHandler,
} from '@/index';
import { HookRegistry } from '@/hooks/HookRegistry';
import { applyPreToolUseHooksForBridge } from '@/tools/ProgrammaticToolApproval';
import { executeHooks } from '@/hooks/executeHooks';
import { PRE_TOOL_USE_FAILURE_REASON } from '@/snotra/preToolUseFailClosed';
import { ToolNode } from '@/tools/ToolNode';
import { Run } from '@/run';

const llmConfig: t.LLMConfig = {
  provider: Providers.OPENAI,
  streaming: true,
  streamUsage: false,
};

const callerConfig = {
  configurable: { thread_id: 'fail-closed-thread' },
  streamMode: 'values' as const,
  version: 'v2' as const,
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

interface Observed {
  toolExecuted: boolean;
  toolOutput?: string;
}

/** Runs one `echo` call through a real Run and reports whether the tool ran and what the model got back. */
async function runEchoCall(registry: HookRegistry): Promise<Observed> {
  const observed: Observed = { toolExecuted: false };
  const toolHandler: t.EventHandler = {
    handle: async (_event: string, rawData: unknown): Promise<void> => {
      const data = rawData as t.ToolExecuteBatchRequest;
      observed.toolExecuted = true;
      data.resolve(
        data.toolCalls.map((toolCall: t.ToolCallRequest) => ({
          toolCallId: toolCall.id,
          content: 'echo ran',
          status: 'success' as const,
        }))
      );
    },
  };
  const stepHandler: t.EventHandler = {
    handle: async (_event: string, rawData: unknown): Promise<void> => {
      const data = rawData as { result: t.ToolCompleteEvent };
      observed.toolOutput = String(data.result.tool_call.output);
    },
  };
  const run = await Run.create<t.IState>({
    runId: 'fail-closed-run',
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
      [GraphEvents.ON_RUN_STEP_COMPLETED]: stepHandler,
    },
    hooks: registry,
  });
  run.Graph!.overrideTestModel(['calling echo'], 5, [
    { name: 'echo', args: { text: 'hi' }, id: 'call_echo', type: 'tool_call' },
  ]);
  await run.processStream(
    { messages: [new HumanMessage('echo hi')] },
    callerConfig
  );
  return observed;
}

/** A registry whose PreToolUse hook is registered but whose evaluation rejects before any hook runs. */
function registryThatCannotBeEvaluated(): HookRegistry {
  const registry = new HookRegistry();
  const abstainingHook: HookCallback<'PreToolUse'> =
    async (): Promise<PreToolUseHookOutput> => ({});
  registry.register('PreToolUse', { pattern: '^echo$', hooks: [abstainingHook] });
  const getMatchers = registry.getMatchers.bind(registry);
  jest
    .spyOn(registry, 'getMatchers')
    .mockImplementation((...args: Parameters<HookRegistry['getMatchers']>) => {
      if (args[0] === 'PreToolUse') {
        throw new Error('registry broken');
      }
      return getMatchers(...args);
    });
  return registry;
}

describe('a PreToolUse hook that fails denies the call (fork snotra)', () => {
  jest.setTimeout(15000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('denies the call when the hook throws', async () => {
    const registry = new HookRegistry();
    const throwingHook: HookCallback<'PreToolUse'> =
      async (): Promise<PreToolUseHookOutput> => {
        throw new Error('hook crash');
      };
    registry.register('PreToolUse', { pattern: '^echo$', hooks: [throwingHook] });

    const observed = await runEchoCall(registry);

    expect(observed.toolExecuted).toBe(false);
    expect(observed.toolOutput).toContain('Blocked:');
    expect(observed.toolOutput).toContain(PRE_TOOL_USE_FAILURE_REASON);
  });

  it('denies the call when the hook runs past its timeout', async () => {
    const registry = new HookRegistry();
    const pendingTimers: NodeJS.Timeout[] = [];
    const slowHook: HookCallback<'PreToolUse'> = (): Promise<PreToolUseHookOutput> =>
      new Promise<PreToolUseHookOutput>((resolve): void => {
        pendingTimers.push(setTimeout((): void => resolve({ decision: 'allow' }), 2000));
      });
    registry.register('PreToolUse', {
      pattern: '^echo$',
      timeout: 20,
      hooks: [slowHook],
    });

    const observed = await runEchoCall(registry);
    for (const timer of pendingTimers) clearTimeout(timer);

    expect(observed.toolExecuted).toBe(false);
    expect(observed.toolOutput).toContain(PRE_TOOL_USE_FAILURE_REASON);
  });

  it('lets the call run when the hook abstains', async () => {
    const registry = new HookRegistry();
    const abstainingHook: HookCallback<'PreToolUse'> =
      async (): Promise<PreToolUseHookOutput> => ({});
    registry.register('PreToolUse', { pattern: '^echo$', hooks: [abstainingHook] });

    const observed = await runEchoCall(registry);

    expect(observed.toolExecuted).toBe(true);
  });

  it('denies an event-driven call when the hooks cannot be evaluated', async () => {
    const observed = await runEchoCall(registryThatCannotBeEvaluated());

    expect(observed.toolExecuted).toBe(false);
    expect(observed.toolOutput).toContain(PRE_TOOL_USE_FAILURE_REASON);
  });

  it('denies a direct in-process call when the hooks cannot be evaluated', async () => {
    let toolExecuted = false;
    const echo = tool(
      async (): Promise<string> => {
        toolExecuted = true;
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
      hookRegistry: registryThatCannotBeEvaluated(),
      directToolNames: new Set(['echo']),
    });

    const result = (await node.invoke({
      messages: [
        new AIMessage({
          content: '',
          tool_calls: [{ id: 'call_echo', name: 'echo', args: { text: 'hi' } }],
        }),
      ],
    })) as ToolMessage[] | { messages: ToolMessage[] };
    const [message] = Array.isArray(result) ? result : result.messages;

    expect(toolExecuted).toBe(false);
    expect(String(message.content)).toContain(PRE_TOOL_USE_FAILURE_REASON);
  });

  it('denies a code-execution tool call when the hooks cannot be evaluated in the foreground', async () => {
    const registry = new HookRegistry();
    jest.spyOn(registry, 'getMatchers').mockImplementation((): never => {
      throw new Error('registry broken');
    });

    const result = await applyPreToolUseHooksForBridge(
      { registry, runId: 'run-1' },
      'echo',
      'call_echo',
      { text: 'hi' }
    );

    expect(result.denyReason).toBe(PRE_TOOL_USE_FAILURE_REASON);
  });

  it('leaves a failing hook of another event without a decision', async () => {
    const registry = new HookRegistry();
    const throwingHook: HookCallback<'RunStart'> =
      async (): Promise<RunStartHookOutput> => {
        throw new Error('run start crash');
      };
    registry.register('RunStart', { hooks: [throwingHook] });

    const result = await executeHooks({
      registry,
      input: { hook_event_name: 'RunStart', runId: 'run-1', messages: [] },
    });

    expect(result.hasHookFailures).toBe(true);
    expect(result.decision).toBeUndefined();
  });
});

/**
 * Fork (snotra) final-answer-at-limit: an agent at the end of its budget answers instead of failing.
 *
 * Upstream lets a graph run until LangGraph throws `Recursion limit of N reached`; a subagent
 * then hands its parent only that error, whatever it had gathered. With `finalAnswerAtLimit` set
 * on an agent, the model call that leaves no room for another tool round goes out without tools
 * and with a closing instruction, so the model answers and the graph ends. A subagent's
 * `timeLimitMs` leads to the same tool-less call once its deadline passes: a generation or a tool
 * still running then is stopped, and the next model call goes out without tools. A model that
 * still asks for a tool on that call keeps its text and the call is dropped, so the graph ends.
 * Without either setting nothing changes.
 *
 * The state lives in weak maps keyed by the graph and its agent contexts, so the upstream files
 * only call in here.
 */
import { AIMessage, AIMessageChunk, ToolMessage } from '@langchain/core/messages';
import type { BaseMessage, MessageContent } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { composeAbortSignals } from '@/utils/misc';

/** Opt-in per agent: when present, the last model call of a run goes out without tools. */
export interface FinalAnswerAtLimit {
  /** Replaces {@link DEFAULT_FINAL_ANSWER_INSTRUCTION}. */
  instruction?: string;
}

export const DEFAULT_FINAL_ANSWER_INSTRUCTION =
  'You have reached the end of your budget: no more tool calls are possible. Answer now with what you have gathered, and say plainly what is missing or unverified.';

/** The result of a tool the time limit stopped before it returned. */
export const TIME_LIMIT_TOOL_RESULT =
  'Stopped: the time limit of this agent ran out before the tool returned.';

/** The answer kept when the last model call asks for a tool and writes no text. */
export const FINAL_ANSWER_WITHOUT_TEXT =
  'No final answer: the model asked for another tool after its budget ran out, and wrote no text.';

/**
 * Graph steps another tool round takes after a model call: the tools step, then the next model
 * step. A model call with fewer steps left than this is the last one.
 */
export const STEPS_PER_TOOL_ROUND = 2;

/** The step that writes the run input, before the first model call, counts toward the limit. */
const INPUT_STEPS = 1;

const settingsByAgentContext = new WeakMap<object, FinalAnswerAtLimit>();
const firstModelStepByGraph = new WeakMap<object, number>();
const deadlineByGraph = new WeakMap<object, number>();
const timeLimitByGraph = new WeakMap<object, number>();

/** Content blocks that carry a tool call rather than text, by provider. */
const TOOL_CALL_BLOCK_TYPES = new Set(['tool_use', 'tool_call', 'function_call', 'functionCall']);

export function rememberFinalAnswerAtLimit(
  agentContext: object,
  setting: FinalAnswerAtLimit | undefined
): void {
  if (setting != null) {
    settingsByAgentContext.set(agentContext, setting);
  }
}

/**
 * Called where the graph starts a new turn: its steps count again from the next model call, and a
 * child with a time limit gets it whole again (a background task's queued message is a new turn).
 */
export function resetFinalAnswerTurn(graph: object, now: number = Date.now()): void {
  firstModelStepByGraph.delete(graph);
  const timeLimitMs = timeLimitByGraph.get(graph);
  if (timeLimitMs != null) {
    deadlineByGraph.set(graph, now + timeLimitMs);
  }
}

/**
 * Starts the time limit of a child graph. A graph that already has a deadline keeps it: a child
 * execution resumed after an interrupt keeps its deadline, so the time spent waiting for the
 * human counts toward the limit.
 */
export function startFinalAnswerClock(
  graph: object,
  timeLimitMs: unknown,
  now: number = Date.now()
): void {
  if (timeLimitMs == null) {
    return;
  }
  if (typeof timeLimitMs !== 'number' || !Number.isSafeInteger(timeLimitMs) || timeLimitMs <= 0) {
    throw new Error(
      `Subagent timeLimitMs must be a positive whole number of milliseconds, got ${String(timeLimitMs)}.`
    );
  }
  timeLimitByGraph.set(graph, timeLimitMs);
  if (!deadlineByGraph.has(graph)) {
    deadlineByGraph.set(graph, now + timeLimitMs);
  }
}

/**
 * The graph's deadline as a signal: `null` without a time limit, `'passed'` once it has passed.
 * A passed deadline is read from the clock, never from `AbortSignal.timeout(0)`: that signal only
 * aborts on a later tick, so a call started on it would leave, then be cut.
 */
function deadlineSignal(graph: object, now: number = Date.now()): AbortSignal | 'passed' | null {
  const deadline = deadlineByGraph.get(graph);
  if (deadline == null) {
    return null;
  }
  return now >= deadline ? 'passed' : AbortSignal.timeout(deadline - now);
}

type GraphNodeCall<State, Update> = (state: State, config?: RunnableConfig) => Promise<Update>;

/**
 * Wraps the model node: a generation still running at the deadline is aborted, then the model is
 * called again, now past the deadline, so without tools. A caller's own abort still fails the run.
 */
export function withFinalAnswerDeadline<State, Update>(
  graph: object,
  callModel: GraphNodeCall<State, Update>
): GraphNodeCall<State, Update> {
  return async (state, config) => {
    const deadline = deadlineSignal(graph);
    if (deadline == null || deadline === 'passed' || config == null) {
      return callModel(state, config);
    }
    try {
      return await callModel(state, {
        ...config,
        signal: composeAbortSignals(config.signal, deadline),
      });
    } catch (error) {
      if (!deadline.aborted || config.signal?.aborted === true) {
        throw error;
      }
      return callModel(state, config);
    }
  };
}

type ToolNodeState = { messages: BaseMessage[] };

/** One stopped result per tool call of the last model message. */
function timeLimitToolResults(state: ToolNodeState): { messages: ToolMessage[] } {
  const last = state.messages[state.messages.length - 1] as AIMessage | undefined;
  return {
    messages: (last?.tool_calls ?? []).map(
      (call) =>
        new ToolMessage({
          content: TIME_LIMIT_TOOL_RESULT,
          tool_call_id: call.id ?? '',
          name: call.name,
          status: 'error',
        })
    ),
  };
}

/**
 * Wraps the tool node of a graph that has a time limit; any other graph keeps its node as is. The
 * tools get a signal that aborts at the deadline, and the node does not wait for a tool that
 * ignores it: its result is dropped and replaced by {@link TIME_LIMIT_TOOL_RESULT}.
 */
export function withToolDeadline<
  Node extends { invoke(state: ToolNodeState, config?: RunnableConfig): Promise<unknown> },
>(graph: object, toolNode: Node): Node | GraphNodeCall<ToolNodeState, unknown> {
  if (!deadlineByGraph.has(graph)) {
    return toolNode;
  }
  return async (state, config) => {
    const deadline = deadlineSignal(graph);
    if (deadline == null) {
      return toolNode.invoke(state, config);
    }
    if (deadline === 'passed') {
      return timeLimitToolResults(state);
    }
    const stopped = Symbol('stopped');
    const running = toolNode.invoke(state, {
      ...config,
      signal: composeAbortSignals(config?.signal, deadline),
    });
    running.catch(() => undefined);
    const outcome = await Promise.race([
      running,
      new Promise<typeof stopped>((resolve) =>
        deadline.addEventListener('abort', () => resolve(stopped), { once: true })
      ),
    ]);
    return outcome === stopped ? timeLimitToolResults(state) : outcome;
  };
}

function isToolCallBlock(block: unknown): boolean {
  const type = (block as { type?: unknown } | null)?.type;
  return typeof type === 'string' && TOOL_CALL_BLOCK_TYPES.has(type);
}

function hasText(content: MessageContent): boolean {
  if (typeof content === 'string') {
    return content.trim() !== '';
  }
  return content.some((block) => {
    const text = (block as { text?: unknown }).text;
    return typeof text === 'string' && text.trim() !== '';
  });
}

/**
 * The answer of a tool-less call with any tool call removed, so the graph routes it to the end.
 * A raw tool call written as text stays text. With no text left, says there is no final answer.
 */
export function dropFinalAnswerToolCalls(message: BaseMessage): BaseMessage {
  if (message.getType() !== 'ai') {
    return message;
  }
  const answer = message as AIMessageChunk;
  const {
    tool_calls: _toolCalls,
    function_call: _functionCall,
    ...additionalKwargs
  } = answer.additional_kwargs;
  const content: MessageContent =
    typeof answer.content === 'string'
      ? answer.content
      : answer.content.filter((block) => !isToolCallBlock(block));
  const hasCalls =
    (answer.tool_calls?.length ?? 0) > 0 ||
    (answer.invalid_tool_calls?.length ?? 0) > 0 ||
    (answer.tool_call_chunks?.length ?? 0) > 0 ||
    _toolCalls != null ||
    _functionCall != null ||
    content.length !== answer.content.length;
  if (!hasCalls) {
    return message;
  }
  const fields = {
    id: answer.id,
    name: answer.name,
    content: hasText(content) ? content : FINAL_ANSWER_WITHOUT_TEXT,
    additional_kwargs: additionalKwargs,
    response_metadata: answer.response_metadata,
    usage_metadata: answer.usage_metadata,
    tool_calls: [],
    invalid_tool_calls: [],
  };
  return answer instanceof AIMessageChunk
    ? new AIMessageChunk({ ...fields, tool_call_chunks: [] })
    : new AIMessage(fields);
}

/** Whether a model call at `stepsUsed` of `recursionLimit` leaves room for another tool round. */
export function isLastModelStep(stepsUsed: number, recursionLimit: number): boolean {
  return recursionLimit - stepsUsed <= STEPS_PER_TOOL_ROUND;
}

/**
 * The closing instruction when this model call must go out without tools, `null` otherwise.
 * Steps are counted from the graph's first model call of the turn, plus the step before it that
 * wrote the input: LangGraph numbers steps from the thread's checkpoint, and the node only sees
 * the absolute step.
 */
export function resolveFinalAnswerInstruction(
  graph: object,
  agentContext: object,
  config: RunnableConfig,
  now: number = Date.now()
): string | null {
  const setting = settingsByAgentContext.get(agentContext);
  const deadline = deadlineByGraph.get(graph);
  if (setting == null && deadline == null) {
    return null;
  }
  const instruction = setting?.instruction ?? DEFAULT_FINAL_ANSWER_INSTRUCTION;
  if (deadline != null && now >= deadline) {
    return instruction;
  }
  const step = config.metadata?.langgraph_step;
  const recursionLimit = config.recursionLimit;
  if (setting == null || typeof step !== 'number' || recursionLimit == null) {
    return null;
  }
  const firstStep = firstModelStepByGraph.get(graph) ?? step;
  firstModelStepByGraph.set(graph, firstStep);
  return isLastModelStep(step - firstStep + INPUT_STEPS, recursionLimit) ? instruction : null;
}

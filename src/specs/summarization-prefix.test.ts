import { AIMessage, HumanMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import type { RecordedMessage } from '@/specs/helpers/recordingOpenAIServer';
import { startRecordingOpenAIServer } from '@/specs/helpers/recordingOpenAIServer';
import { Providers } from '@/common';
import { Run } from '@/run';

const SUMMARY_TEXT = 'Earlier turns, summarized.';
const ANSWER_TEXT = 'ok';
/** Ten characters make one token: four turns and a question of 100 tokens each fit in
 *  the window, a later question of 1 200 tokens does not. */
const CHARACTERS_PER_TOKEN = 10;
const MAX_CONTEXT_TOKENS = 2_000;
const TURN_CHARACTERS = 1_000;
const OVERFLOWING_CHARACTERS = 12_000;

function turn(index: number, characters: number): BaseMessage[] {
  return [
    new HumanMessage(`question ${index} `.padEnd(characters, 'q')),
    new AIMessage(`answer ${index} `.padEnd(characters, 'a')),
  ];
}

async function runOnce(
  baseURL: string,
  runId: string,
  messages: BaseMessage[]
): Promise<void> {
  const run = await Run.create({
    runId,
    skipCleanup: true,
    tokenCounter: (message: BaseMessage) =>
      Math.ceil(
        (typeof message.content === 'string'
          ? message.content.length
          : JSON.stringify(message.content).length) / CHARACTERS_PER_TOKEN
      ),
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
          maxContextTokens: MAX_CONTEXT_TOKENS,
          summarizationEnabled: true,
          summarizationConfig: { provider: Providers.OPENAI, model: 'fake' },
        },
      ],
    },
  });
  await run.processStream(
    { messages },
    { configurable: { thread_id: runId }, version: 'v2' }
  );
}

/** Role and opening words of each message: enough to name the first that differs. */
const outline = (messages: RecordedMessage[]): string[] =>
  messages.map(({ role, content }) => `${role}: ${String(content).slice(0, 12)}`);

describe('automatic compaction request prefix', () => {
  let provider: Awaited<ReturnType<typeof startRecordingOpenAIServer>>;
  beforeAll(async () => {
    provider = await startRecordingOpenAIServer({
      summaryText: SUMMARY_TEXT,
      reply: () => ({ content: ANSWER_TEXT }),
    });
  });
  afterAll(() => provider.server.close());

  it('starts the summarization request with the messages of the request before it', async () => {
    const history = [1, 2, 3, 4].flatMap((index) => turn(index, TURN_CHARACTERS));
    const firstQuestion = new HumanMessage(
      'question 5 '.padEnd(TURN_CHARACTERS, 'q')
    );
    await runOnce(provider.baseURL, 'prefix-first', [...history, firstQuestion]);
    expect(provider.requests).toHaveLength(1);
    const previous = provider.requests[0].messages;

    const overflowingQuestion = new HumanMessage(
      'question 6 '.padEnd(OVERFLOWING_CHARACTERS, 'q')
    );
    await runOnce(provider.baseURL, 'prefix-second', [
      ...history,
      firstQuestion,
      new AIMessage(ANSWER_TEXT),
      overflowingQuestion,
    ]);
    const summarization = provider.requests[1];
    expect(summarization.isSummary).toBe(true);
    expect(outline(summarization.messages.slice(0, previous.length))).toEqual(
      outline(previous)
    );
    expect(summarization.messages.slice(0, previous.length)).toEqual(previous);

    /** The compaction still does its job: the next request carries the summary and the
     *  latest question, not the summarized turns. */
    const afterSummary = provider.requests[2].messages;
    expect(JSON.stringify(afterSummary)).toContain(SUMMARY_TEXT);
    expect(outline(afterSummary).join('\n')).toContain('user: question 6 q');
    expect(outline(afterSummary).join('\n')).not.toContain('user: question 1 q');
  });
});

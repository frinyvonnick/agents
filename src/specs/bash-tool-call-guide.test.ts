import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { HumanMessage } from '@langchain/core/messages';
import type * as t from '@/types';
import { buildBashExecutionToolDescription } from '@/tools/BashExecutor';
import { Constants, GraphEvents, Providers } from '@/common';
import { Run } from '@/run';

const FINAL_ANSWER = 'Done.';
const COMMAND_NOT_FOUND =
  'stdout:\n(no output)\nstderr:\nbash: line 1: get_logs: command not found\n';

type RecordedRequest = {
  messages: { role: string; content: unknown }[];
  tools: { function: { name: string; description: string } }[];
};

/**
 * A local OpenAI-compatible server standing for the model of 31/12/2026: it runs an agent tool as
 * a shell command through `bash_tool`, then answers once it reads the result.
 */
function startScriptedServer(): Promise<{
  server: http.Server;
  baseURL: string;
  requests: RecordedRequest[];
}> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const parsed = JSON.parse(body) as Partial<RecordedRequest>;
      requests.push({
        messages: parsed.messages ?? [],
        tools: parsed.tools ?? [],
      });
      const hasResult = (parsed.messages ?? []).some(
        (message) => message.role === 'tool'
      );
      const message = hasResult
        ? { role: 'assistant', content: FINAL_ANSWER }
        : {
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'call_bash',
                type: 'function',
                function: {
                  name: Constants.BASH_TOOL,
                  arguments: JSON.stringify({ command: 'get_logs --since 1h' }),
                },
              },
            ],
          };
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
              finish_reason: hasResult ? 'stop' : 'tool_calls',
            },
          ],
        })
      );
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

const emptySchema = { type: 'object', properties: {}, required: [] };

describe('bash_tool guides an agent tool call to run_tools_with_bash (fork snotra)', () => {
  jest.setTimeout(30_000);

  let provider: Awaited<ReturnType<typeof startScriptedServer>>;
  beforeEach(async () => {
    provider = await startScriptedServer();
  });
  afterEach(() => {
    provider.server.closeAllConnections();
    provider.server.close();
  });

  it.each([true, false])(
    'tells the model which tool runs a script that calls tools, before and after the mistake (run_tools_with_bash offered: %s)',
    async (programmatic) => {
      const agent = {
        agentId: 'sre',
        provider: Providers.OPENAI,
        clientOptions: {
          model: 'scripted',
          apiKey: 'test-key',
          streaming: false,
          configuration: { baseURL: provider.baseURL },
        },
        instructions: 'You are an SRE agent.',
        maxContextTokens: 100_000,
        toolDefinitions: [
          {
            name: Constants.BASH_TOOL,
            description: buildBashExecutionToolDescription(),
            parameters: emptySchema,
          },
          {
            name: 'get_logs_mcp_coolify',
            description: 'Reads the logs of an application.',
            parameters: emptySchema,
            defer_loading: true,
          },
          ...(programmatic
            ? [
                {
                  name: Constants.BASH_PROGRAMMATIC_TOOL_CALLING,
                  description: 'Runs a bash script that calls tools.',
                  parameters: emptySchema,
                },
              ]
            : []),
        ],
      } as unknown as t.AgentInputs;
      const run = await Run.create({
        runId: `bash-tool-call-guide-${programmatic}`,
        skipCleanup: true,
        graphConfig: { type: 'standard', agents: [agent] },
        customHandlers: {
          [GraphEvents.ON_TOOL_EXECUTE]: {
            handle: (_event: string, data: t.StreamEventData): void => {
              const batch = data as t.ToolExecuteBatchRequest;
              batch.resolve(
                batch.toolCalls.map((toolCall) => ({
                  toolCallId: toolCall.id,
                  status: 'success' as const,
                  content: COMMAND_NOT_FOUND,
                }))
              );
            },
          },
        },
      } as never);
      await run.processStream(
        { messages: [new HumanMessage('Read the logs.')] },
        {
          configurable: { thread_id: `bash-tool-call-guide-${programmatic}` },
          version: 'v2',
          recursionLimit: 10,
        } as never
      );

      const offeredBash = provider.requests[0].tools.find(
        (offered) => offered.function.name === Constants.BASH_TOOL
      );
      expect(offeredBash?.function.description).toContain(
        '`run_tools_with_bash`'
      );

      const toolResult = provider.requests[1].messages.find(
        (message) => message.role === 'tool'
      );
      const content = String(toolResult?.content);
      expect(content).toContain('bash: line 1: get_logs: command not found');
      expect(content).toContain(
        '`get_logs_mcp_coolify` is also a tool of this agent'
      );
      expect(content).toContain('`tool_search`');
      if (programmatic) {
        expect(content).toContain('from a script with `run_tools_with_bash`');
      } else {
        expect(content).not.toContain('run_tools_with_bash');
      }
    }
  );
});

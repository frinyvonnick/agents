import http from 'node:http';
import type { AddressInfo } from 'node:net';

export type RecordedMessage = { role: string; content: unknown };
export type RecordedRequest = { messages: RecordedMessage[]; isSummary: boolean };
export type RecordedReply = {
  content: string;
  toolCalls?: { id: string; name: string }[];
};

export const textOf = (content: unknown): string =>
  typeof content === 'string' ? content : JSON.stringify(content);

/**
 * A local OpenAI-compatible Chat Completions server that records every request
 * body, so a test reads what would leave the process (the bytes a prefix-cached
 * server such as llama-server compares), not the graph's internals. A request
 * whose last message is a user message mentioning "summar" is the compaction
 * request; `reply` answers every other one.
 */
export function startRecordingOpenAIServer({
  summaryText,
  reply,
}: {
  summaryText: string;
  reply: (agentRequestIndex: number) => RecordedReply;
}): Promise<{ server: http.Server; baseURL: string; requests: RecordedRequest[] }> {
  const requests: RecordedRequest[] = [];
  let agentRequestIndex = 0;
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const parsed = JSON.parse(body) as { messages: RecordedMessage[]; stream?: boolean };
      const last = parsed.messages[parsed.messages.length - 1];
      const isSummary = last.role === 'user' && /summar/i.test(textOf(last.content));
      requests.push({ messages: parsed.messages, isSummary });
      const answer = isSummary ? { content: summaryText } : reply(agentRequestIndex++);
      const toolCalls = answer.toolCalls?.map(({ id, name }) => ({
        id,
        type: 'function',
        function: { name, arguments: '{}' },
      }));
      const finishReason = toolCalls != null ? 'tool_calls' : 'stop';
      if (parsed.stream === true) {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const chunk = (delta: object, finish: string | null): string =>
          `data: ${JSON.stringify({
            id: 'fake',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'fake',
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
        response.write(chunk({ role: 'assistant', content: answer.content }, null));
        response.write(chunk({}, 'stop'));
        response.end('data: [DONE]\n\n');
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          id: `fake_${requests.length}`,
          object: 'chat.completion',
          created: 1,
          model: 'fake',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: answer.content, tool_calls: toolCalls },
              finish_reason: finishReason,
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

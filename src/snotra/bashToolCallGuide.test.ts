import { describe, it, expect } from '@jest/globals';
import {
  BashExecutionToolDescription,
  buildBashExecutionToolDescription,
} from '@/tools/BashExecutor';
import { bashToolCallGuide } from '@/snotra/bashToolCallGuide';

const withProgrammatic = new Map<string, boolean>([
  ['get_logs_mcp_coolify', true],
  ['web_search', false],
  ['run_tools_with_bash', false],
]);
const withoutProgrammatic = new Map<string, boolean>([
  ['get_logs_mcp_coolify', true],
  ['web_search', false],
]);

/** A whole output without a space, as a base64 blob or a minified line. */
const LARGE_OUTPUT_CHARS = 100_000;
const LARGE_OUTPUT_BUDGET_MS = 1_000;

describe('bash_tool guides tool calls to run_tools_with_bash (fork snotra)', () => {
  it('says in its description that it exposes no tools, and names run_tools_with_bash only when offered', () => {
    for (const description of [
      BashExecutionToolDescription,
      buildBashExecutionToolDescription({ statefulSessions: true }),
      buildBashExecutionToolDescription({ attachedWorkspace: true }),
    ]) {
      expect(description).toContain(
        'This tool exposes no agent tools; to call tools from a script, use `run_tools_with_bash` when it is offered.'
      );
    }
  });

  it('names run_tools_with_bash when a script runs an agent tool as a command and the agent has it', () => {
    const guide = bashToolCallGuide(
      'stdout:\n(no output)\nstderr:\nbash: line 1: web_search: command not found\n',
      () => withProgrammatic
    );
    expect(guide).toContain(
      '`web_search` is also a tool of this agent: `bash_tool` cannot call it.'
    );
    expect(guide).toContain('`run_tools_with_bash`');
    expect(guide).not.toContain('tool_search');
  });

  it('only says to call the tool directly when the agent has no run_tools_with_bash', () => {
    const guide = bashToolCallGuide(
      'stderr:\nbash: line 1: web_search: command not found\n',
      () => withoutProgrammatic
    );
    expect(guide).toContain('`web_search` is also a tool of this agent');
    expect(guide).toContain('Call it directly.');
    expect(guide).not.toContain('run_tools_with_bash');
  });

  it('finds an MCP tool by its bare name and reminds that a deferred tool needs tool_search first', () => {
    for (const missing of ['get_logs', 'get_logs_mcp_coolify']) {
      const guide = bashToolCallGuide(
        `stderr:\nsh: 1: ${missing}: not found\n`,
        () => withProgrammatic
      );
      expect(guide).toContain(
        '`get_logs_mcp_coolify` is also a tool of this agent'
      );
      expect(guide).toContain('`run_tools_with_bash`');
      expect(guide).toContain('`tool_search`');
    }
  });

  it('names every MCP server that exposes the bare name', () => {
    const guide = bashToolCallGuide(
      'bash: get_logs: command not found\n',
      () =>
        new Map([
          ['get_logs_mcp_a', false],
          ['get_logs_mcp_b', false],
        ])
    );
    expect(guide).toContain('`get_logs_mcp_a` is also a tool of this agent');
    expect(guide).toContain('`get_logs_mcp_b` is also a tool of this agent');
  });

  it('says nothing for a missing command that is not an agent tool', () => {
    let listed = false;
    expect(
      bashToolCallGuide('stderr:\nbash: jq: command not found\n', () => {
        listed = true;
        return withProgrammatic;
      })
    ).toBe('');
    expect(listed).toBe(true);
    expect(
      bashToolCallGuide('stdout:\nok\n', () => {
        throw new Error('no list without a missing command');
      })
    ).toBe('');
  });

  it('reads a large output without a space in linear time', () => {
    const output = `stdout:\n${'a'.repeat(LARGE_OUTPUT_CHARS)}\nstderr:\nbash: line 1: web_search: command not found\n`;
    const startedAt = performance.now();
    const guide = bashToolCallGuide(output, () => withProgrammatic);
    expect(performance.now() - startedAt).toBeLessThan(LARGE_OUTPUT_BUDGET_MS);
    expect(guide).toContain('`web_search` is also a tool of this agent');
  });
});

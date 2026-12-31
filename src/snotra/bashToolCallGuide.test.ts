import { describe, it, expect } from '@jest/globals';
import {
  BashExecutionToolDescription,
  buildBashExecutionToolDescription,
} from '@/tools/BashExecutor';
import { bashToolCallGuide } from '@/snotra/bashToolCallGuide';

const agentTools = new Map<string, boolean>([
  ['get_logs_mcp_coolify', true],
  ['web_search', false],
]);
const listAgentTools = (): ReadonlyMap<string, boolean> => agentTools;

describe('bash_tool guides tool calls to run_tools_with_bash (fork snotra)', () => {
  it('says in its description that it exposes no tools, and names run_tools_with_bash', () => {
    for (const description of [
      BashExecutionToolDescription,
      buildBashExecutionToolDescription({ statefulSessions: true }),
      buildBashExecutionToolDescription({ attachedWorkspace: true }),
    ]) {
      expect(description).toContain('exposes no agent tools');
      expect(description).toContain('`run_tools_with_bash`');
    }
  });

  it('names run_tools_with_bash when a script runs an agent tool as a command', () => {
    const guide = bashToolCallGuide(
      'stdout:\n(no output)\nstderr:\nbash: line 1: web_search: command not found\n',
      listAgentTools
    );
    expect(guide).toContain('`web_search` is a tool of this agent, not a shell command');
    expect(guide).toContain('`run_tools_with_bash`');
    expect(guide).not.toContain('tool_search');
  });

  it('finds an MCP tool by its bare name and reminds that a deferred tool needs tool_search first', () => {
    for (const missing of ['get_logs', 'get_logs_mcp_coolify']) {
      const guide = bashToolCallGuide(
        `stderr:\nsh: 1: ${missing}: not found\n`,
        listAgentTools
      );
      expect(guide).toContain('`get_logs_mcp_coolify` is a tool of this agent');
      expect(guide).toContain('`run_tools_with_bash`');
      expect(guide).toContain('`tool_search`');
    }
  });

  it('says nothing for a missing command that is not an agent tool', () => {
    let listed = false;
    expect(
      bashToolCallGuide('stderr:\nbash: jq: command not found\n', () => {
        listed = true;
        return agentTools;
      })
    ).toBe('');
    expect(listed).toBe(true);
    expect(bashToolCallGuide('stdout:\nok\n', () => {
      throw new Error('no list without a missing command');
    })).toBe('');
  });
});

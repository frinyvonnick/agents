import { Constants } from '@/common';

/** `bash: line 1: name: command not found`, `sh: 1: name: not found`. */
const MISSING_COMMAND = /([A-Za-z_][\w.-]*): (?:command )?not found/g;

function resolveAgentTool(
  missing: string,
  agentTools: ReadonlyMap<string, boolean>
): string | undefined {
  if (agentTools.has(missing)) {
    return missing;
  }
  const prefix = `${missing}${Constants.MCP_DELIMITER}`;
  for (const name of agentTools.keys()) {
    if (name.startsWith(prefix)) {
      return name;
    }
  }
  return undefined;
}

/**
 * Snotra fork: a `bash_tool` script that runs an agent tool as a command gets
 * `command not found` with exit code 0, and the model is left guessing.
 * Returns the note to append to that output (empty when no missing command is
 * an agent tool). `listAgentTools` maps each tool name to whether it is
 * deferred, and is only called when a command is missing.
 */
export function bashToolCallGuide(
  output: string,
  listAgentTools: () => ReadonlyMap<string, boolean>
): string {
  const missing = new Set(
    Array.from(output.matchAll(MISSING_COMMAND), (match) => match[1])
  );
  if (missing.size === 0) {
    return '';
  }
  const agentTools = listAgentTools();
  const notes = new Set<string>();
  for (const command of missing) {
    const name = resolveAgentTool(command, agentTools);
    if (name == null) {
      continue;
    }
    const deferred =
      agentTools.get(name) === true
        ? ` It is deferred: find it with \`${Constants.TOOL_SEARCH}\` in an earlier turn first.`
        : '';
    notes.add(
      `Note: \`${name}\` is a tool of this agent, not a shell command: \`${Constants.BASH_TOOL}\` exposes no tools. Call it directly, or from a script with \`${Constants.BASH_PROGRAMMATIC_TOOL_CALLING}\`.${deferred}`
    );
  }
  return notes.size === 0 ? '' : `\n\n${Array.from(notes).join('\n')}`;
}

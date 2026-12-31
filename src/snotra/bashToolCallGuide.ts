import { Constants } from '@/common';

const NOT_FOUND = 'not found';

/**
 * `bash: line 1: name: command not found`, `sh: 1: name: not found`. The
 * lookbehind starts a name only at its first character, so a long run of name
 * characters (a base64 blob) is scanned once, not once per position.
 */
const MISSING_COMMAND =
  /(?<![\w.-])([A-Za-z_][\w.-]*): (?:command )?not found/g;

function resolveAgentTools(
  missing: string,
  agentTools: ReadonlyMap<string, boolean>
): string[] {
  if (agentTools.has(missing)) {
    return [missing];
  }
  const prefix = `${missing}${Constants.MCP_DELIMITER}`;
  return Array.from(agentTools.keys()).filter((name) =>
    name.startsWith(prefix)
  );
}

function describeAgentTool(
  name: string,
  deferred: boolean,
  programmatic: boolean
): string {
  const howToCall = programmatic
    ? `Call it directly, or from a script with \`${Constants.BASH_PROGRAMMATIC_TOOL_CALLING}\`.`
    : 'Call it directly.';
  const discovery = deferred
    ? ` It is deferred: find it with \`${Constants.TOOL_SEARCH}\` in an earlier turn first.`
    : '';
  return `Note: \`${name}\` is also a tool of this agent: \`${Constants.BASH_TOOL}\` cannot call it. ${howToCall}${discovery}`;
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
  if (!output.includes(NOT_FOUND)) {
    return '';
  }
  const missing = new Set(
    Array.from(output.matchAll(MISSING_COMMAND), (match) => match[1])
  );
  if (missing.size === 0) {
    return '';
  }
  const agentTools = listAgentTools();
  const programmatic = agentTools.has(Constants.BASH_PROGRAMMATIC_TOOL_CALLING);
  const notes = new Set<string>();
  for (const command of missing) {
    for (const name of resolveAgentTools(command, agentTools)) {
      notes.add(
        describeAgentTool(name, agentTools.get(name) === true, programmatic)
      );
    }
  }
  return notes.size === 0 ? '' : `\n\n${Array.from(notes).join('\n')}`;
}

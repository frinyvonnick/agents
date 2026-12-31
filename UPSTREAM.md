# UPSTREAM.md — the Snotra fork of `@librechat/agents`

This branch, `snotra`, is `@librechat/agents` with the commits Snotra needs, for the LibreChat
fork (`frinyvonnick/LibreChat`, branch `snotra`). Nothing goes to npm and no pull request goes to
upstream (decision of 23/12/2026). The LibreChat fork installs the tarball that the
`Snotra release` workflow attaches to a GitHub release of this repository.

## 1. Where it starts

- Upstream: `https://github.com/LibreChat-AI/agents`, tag `v4.2.31` (`73234b0c`), the version the
  LibreChat base `f445c04b7` asks for.
- Remotes of a working clone: `origin` = upstream, `snotra` = `https://github.com/frinyvonnick/agents.git`.

## 2. How to move to a new upstream version

1. `git fetch origin --tags`, then `git merge v<new>` into `snotra` (one merge, no rebase: the
   branch is protected against force pushes like the LibreChat fork's).
2. Each commit of § 3 keeps its scenario: run `npm run typecheck` and the suites of the release
   workflow. A scenario that upstream now meets on its own (its test is green without our code)
   lets the commit go: revert it in a commit that says why, and move its section to § 5.
3. Push `snotra`, then a tag `v<new>-snotra.1`: the workflow tests, builds and releases. In the
   LibreChat fork, point the root `overrides` entry at the new tarball and refresh the lockfile.

## 3. Added commits

`node scripts/snotra-upstream.mjs` refuses a branch where a commit added since the base is missing
from this list (commits that touch this file and the check alone are exempt). The release workflow
runs it.

| Commit     | What it does                                                                                                                                                               |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `6443c8e7` | The summary request starts with the request before it (unpruned history)                                                                                                   |
| `483ca741` | A token trigger summarizes before any prune                                                                                                                                |
| `43049b95` | A long last turn is cut inside when it alone fills the window                                                                                                              |
| `2e4cfde7` | The prune cut is held until the budget is reached again                                                                                                                    |
| `6a580655` | Every summary exit without a summary says why at warn                                                                                                                      |
| `8a2fc532` | The release workflow attaches the tarball to a GitHub release                                                                                                              |
| `fa83a2c5` | The held cut is held by message id, so another turn's list is never cut by it                                                                                              |
| `3ca7c33a` | The release workflow pins its actions and checks this list                                                                                                                 |
| `1f18554b` | The release check counts from the tag's upstream version; the write token stays out of git                                                                                 |
| `ac1fdf3a` | Two submodule links from upstream v3.7.17, without `.gitmodules`, leave the index: the checkout of the release no longer fails on them                                     |
| `30358783` | An agent at the end of its steps (`finalAnswerAtLimit`), or a subagent past its `timeLimitMs`, makes a last model call without tools and answers instead of failing        |
| `0a4dce5e` | A PreToolUse hook that throws or runs past its timeout denies the call it was asked about, instead of leaving it to the other hooks                                        |
| `4dd795a8` | A killed local process keeps nothing past `maxSpawnedBytes` and ends the call even when a descendant holds its pipes; on Windows the kill takes the whole process tree     |
| `a3118cb9` | `humanInTheLoop.arbiter` decides a folded PreToolUse `ask` before a human sees it; `requiresHuman` and a reviewed call keep the pause; any arbiter failure keeps the pause |
| `91299b85` | The arbiter is not asked when the card lacks `approve` or the call lacks an id; a batch is judged at once; on resume an unconfirmed arbiter allow refuses that call alone  |
| `0240e986` | `bash_tool` says it exposes no agent tools; a `command not found` on an agent tool name gets a note (`tool_search` when deferred)                                          |
| `118f8302` | The note reads the output in linear time, names `run_tools_with_bash` only when the agent has it, and names every MCP server of a bare name                                |
| `df3a4ba9` | The scenario of `118f8302` indented as eslint asks (no behaviour change)                                                                                                   |

## 4. Scenarios, seen from outside

Each scenario drives a real `Run` against a local OpenAI-compatible server and reads the requests
it receives or the agent logs: the compaction scenarios use
`src/specs/helpers/recordingOpenAIServer.ts`, the final-answer scenario a scripted server of its
own that also records the `tools` field. Each one is red on the commit before its own.

### The summary request keeps the request prefix

- Given a history over the pruning budget, with summarization on
- When the graph asks for a summary
- Then the summary request starts with the same messages as the agent request before it, and the
  pruned messages reach the summarizer; when that history cannot fit the summarizer's budget, the
  pruned window is summarized instead (upstream behaviour)

Commit: `6443c8e7` — Test: `src/specs/summarization-prefix.test.ts` (« starts the summarization
request with the messages of the request before it ») ; `src/summarization/__tests__/input.test.ts`

### A token trigger summarizes before any prune

- Given `summarization.trigger` of type `token_ratio` or `remaining_tokens`, below the pruning budget
- When a tool loop grows the conversation past the trigger
- Then a summary is requested before any request is pruned, from the prefix of the request before it

Commit: `483ca741` — Test: `src/specs/compaction-preventive.test.ts` ;
`src/summarization/__tests__/trigger.test.ts`

### A long last turn is cut inside

- Given a conversation whose last turn (hundreds of tool calls) alone exceeds the recent window
- When the graph summarizes
- Then the old tool calls of that turn go into the summary; the request after it no longer carries
  them

Commit: `43049b95` — Test: `src/specs/compaction-long-turn.test.ts` ;
`src/messages/__tests__/recency.test.ts`

### The prune cut holds until the budget

- Given a summarizing agent whose every summary fails, over its pruning budget
- When it keeps calling tools
- Then every request after the first cut starts at the same message (cut down to
  `summarization.pruneFloorRatio`, default 0.6 of the budget), until the budget is reached again
- And a second, shorter turn on the same run that fits the budget goes whole: the cut is held by
  the id of its first kept message, found again only in a list that holds it

Commit: `2e4cfde7`, `fa83a2c5` — Test: `src/specs/compaction-held-cut.test.ts` (« keeps the cut
still when the summary fails » ; « never drops a message that fits the budget: the next turn on the
same run goes whole ») ; `src/messages/__tests__/heldCut.test.ts`

### Every summary exit without a summary says why

- Given summaries that fail, or a recent window that retains everything
- When the graph keeps the history without a summary
- Then it logs at `warn` with an `errorCode` (`exhausted`, `nothing_to_summarize`,
  `instructions_exceed_budget`, `empty_output`, or the provider error)

Commit: `6a580655` — Test: `src/specs/compaction-exit-logs.test.ts`

### An agent at the end of its budget answers instead of failing

- Given an agent with `finalAnswerAtLimit` set, whose model keeps calling tools
- When its next model call leaves no room for another tool round under the run's `recursionLimit`
- Then that call goes out without tools, its last message is the closing instruction (« answer now
  with what you have, say what is missing »), and the run ends on the model's text instead of
  `Recursion limit of N reached`; a subagent hands that text to its parent in place of
  `Subagent error: Recursion limit…`
- And a tool call the model still returns on that call is dropped, its text kept (with no text, a
  sentence says there is no final answer); a raw `<tool_call>` written as text stays text and runs
  nothing
- And a subagent whose config sets `timeLimitMs` (a positive whole number, anything else is
  refused with an error) stops a generation or a tool still running at the deadline, then makes
  the same tool-less call; the deadline restarts at each turn of a background task, and the wait
  for a human approval counts toward it
- And without either setting the run fails at the limit as upstream does

Commit: `30358783` — Test: `src/specs/final-answer-at-limit.test.ts` ;
`src/snotra/finalAnswerAtLimit.test.ts`

Known limits: the step count starts at the graph's first model call of the turn; it does not see
the steps a background subagent keeps for its seals (`MAX_BACKGROUND_SUBAGENT_SEALS`, added to the
limit), nor the share of each member of a multi-agent graph, which is counted against the whole
graph's limit. A stray tool call already streamed to the host shows there as a call without
result, and a host that runs tools while the stream arrives may have run it. A tool the deadline
stops keeps running in the background if it ignores the signal; its result is dropped. The final
call itself has no time bound.

### A PreToolUse hook that fails denies the call

- Given a PreToolUse hook (a host approval gate) that throws, or runs past its timeout
  (`DEFAULT_HOOK_TIMEOUT_MS` or the matcher's `timeout`)
- When the agent calls a tool its matcher covers
- Then the tool does not run and the model reads
  `Blocked: Approval policy could not be evaluated`, in every approval mode; upstream folded the
  failure into `hasHookFailures` only, so
  the call ran on the other hooks' decision (a `bypass` policy let it through) unless the run was a
  background subagent in deny mode
- And the same refusal comes when the hook chain itself cannot be evaluated (the evaluation
  rejects before any hook answers), on the direct in-process path, on the event-driven path and on
  the code-execution bridge
- And a hook that abstains (`{}`) still lets the call run; a failing hook of another event
  (`RunStart`, `PostToolUse`…) still adds no decision

Intended behaviour change: every PreToolUse hook that fails now blocks the tool it judges, not
only the host's approval hooks (the static policy hook, a session review, a code-environment hook
of the LibreChat fork too). A hook that must not gate a call has to return `{}` rather than throw.

Commit: `0a4dce5e` — Test: `src/snotra/preToolUseFailClosed.test.ts` (« denies the call
when the hook throws » ; « … runs past its timeout » ; « denies an event-driven call when the hooks
cannot be evaluated » ; « denies a direct in-process call … » ; « denies a code-execution tool call
… ») ; `src/hooks/__tests__/toolHooks.test.ts` (« a hook error denies the call — the tool does not
execute »)

Known limits: a matcher whose `pattern` does not compile is still skipped here (the hook does not
run and adds nothing). The LibreChat fork compiles its approval hook matchers itself, and a matcher
that does not compile there denies every tool: decided as the safe choice, since nobody can tell
which tools it guarded. A failing `SubagentStart` hook keeps upstream behaviour outside background
deny mode.

### A killed local process stays bounded

- Given a local tool command that floods its output (`yes`) or runs past `timeoutMs`
- When the engine kills it
- Then nothing more is kept or written to the spill file (`lc-local-output-*.txt` in the OS temp
  folder), which never holds more than `maxSpawnedBytes` plus its headers; upstream kept reading
  after the kill and spilled every later chunk, without limit (140 GB written by one upstream test
  on Windows, 26/12/2026)
- And the call ends at the child's `exit` (after `KILLED_CHILD_DRAIN_MS`), or that long after the
  escalation SIGKILL, without waiting for `close`: its pipes are destroyed, so a descendant that
  holds them (Windows: `child.kill` ends `bash.exe`, not the `yes.exe` it started) no longer keeps
  the call open forever; a child never seen dead is reported as killed by `SIGKILL` (code 137)
- And on Windows the kill runs `%SystemRoot%\System32\taskkill.exe /PID <pid> /T /F` (plain
  `taskkill` without `SystemRoot`), arguments as an array, bounded by `TASKKILL_TIMEOUT_MS`; when
  it fails, a warning says so and `child.kill` ends the shell alone; a shell that has already
  exited gets no taskkill, since its pid may belong to another process by then

Commit: `4dd795a8` — Test: `src/snotra/boundedLocalSpawn.test.ts` (« ends the call when
the killed child exits but its pipes never close » ; « writes nothing past the cap once the child is
killed » ; « ends at the end of the kill escalation when the child ignores every signal » ;
« reports the signal of a child that dies of the escalation SIGKILL » ; « kills the whole process
tree with taskkill /T, by its absolute path and with a timeout » ; « never runs taskkill for a shell
that has already exited… » ; « says taskkill failed, then kills the shell alone » ; « reports the SIGTERM it sent when its
taskkill ends the tree » ; « reports the SIGKILL it sent when the escalation taskkill ends the
tree »), driven by a fake child given through
`exec.spawn`, no real process; the upstream tests that spill now remove their file, and the three
that start a real `yes` (`src/tools/__tests__/LocalExecutionTools.test.ts`) are skipped on Windows
until the tree kill is proven on a real Windows host

Known limits: a child that exits on its own before the kill (a command that left a background
process behind) still waits for `close` until `timeoutMs`; on Windows no taskkill runs for the
dead shell, so the orphan keeps running, but its pipes are destroyed and the call ends after the
escalation. After a kill on `timeoutMs`, output is still kept for the escalation and the drain
(about 2.2 s), within `maxSpawnedBytes`. On Windows a tree ended by our taskkill /F exits with code 1
and no signal; it is reported as killed by the signal that taskkill stood for (`SIGTERM`, then
`SIGKILL` for the escalation), as Node reported a `child.kill`. The real taskkill on a real `bash.exe` → `yes.exe` tree is not proven yet: only the fake child
covers it.

### An arbiter decides the asks before a human sees them

- Given a foreground HITL run (`humanInTheLoop.enabled`) with `humanInTheLoop.arbiter`, and a
  PreToolUse hook that asks approval for a call
- When the agent makes the call
- Then the arbiter receives the call after every hook rewrite (`updatedInput`), the folded reason
  and the list of hooks that asked (`askedBy`: reason and matcher pattern); on `allow` the call
  runs with no pause and the pending one-shot approval is cleared, on `ask` the pause happens with
  the arbiter's reason at the head of the card
- And an arbiter that throws, runs past `arbiterTimeoutMs` (10 s by default) or answers anything
  but `allow` / `ask` keeps the pause
- And a hook that asks with `requiresHuman: true` (folded with OR) keeps the pause without the
  arbiter being asked; so does a call a human already reviewed, on resume
- And each call of a batch is decided on its own; the direct in-process path behaves the same
- And without an arbiter, nothing changes

Commit: `a3118cb9`, `91299b85` — Test: `src/snotra/toolApprovalArbiter.test.ts`

- And the arbiter is not asked about a call whose card would not offer `approve`
  (`allowedDecisions` without it), nor about a call without an id; the calls of a batch are judged
  at the same time
- And on resume, a call the arbiter allowed in the pass that paused (absent from the reviewed batch)
  is judged again; if the arbiter does not allow it again, that call alone is refused with
  `The approval arbiter did not confirm this call on resume — failing closed`, and the calls the
  human approved run
- And a one-shot hook whose ask the arbiter allowed leaves no pending approval behind

Known limits: a call allowed by the arbiter can be refused on resume when the arbiter changes its
mind or fails then; it never runs without the arbiter's or a human's yes.

### `bash_tool` points tool calls to `run_tools_with_bash`

- Given an event-driven agent with `bash_tool` (its description from
  `buildBashExecutionToolDescription`) and a deferred MCP tool `get_logs_mcp_coolify`
- When the model runs `get_logs` as a command through `bash_tool` and the host returns
  `bash: line 1: get_logs: command not found` (exit code 0, as on 31/12/2026)
- Then the `bash_tool` offered in the first request says it exposes no agent tools and that
  scripts which call tools use `run_tools_with_bash` when it is offered, and the tool result in the
  next request keeps the output and adds a note: `get_logs_mcp_coolify` is also a tool of this
  agent that `bash_tool` cannot call, to call directly, after finding it with `tool_search` in an
  earlier turn since it is deferred
- And the note adds « or from a script with `run_tools_with_bash` » only when the agent has that
  tool
- And a missing command that is no agent tool (`jq`) gets no note; a bare name exposed by several
  MCP servers names each of them; a 100 000-character output without a space is read in under a
  second (the first expression took 21 s on it)

Commit: `0240e986`, `118f8302`, `df3a4ba9` — Test: `src/specs/bash-tool-call-guide.test.ts` (« tells the model
which tool runs a script that calls tools, before and after the mistake (run_tools_with_bash
offered: true / false) ») ; `src/snotra/bashToolCallGuide.test.ts` (« says nothing for a missing
command that is not an agent tool » ; « names every MCP server that exposes the bare name » ;
« reads a large output without a space in linear time »)

Known limits: only the event-driven path (the LibreChat fork's) adds the note; the direct
in-process path does not. A `bash_tool` run in the background returns its result through
`check_background_task`, which gets no note. The LibreChat fork writes its own `bash_tool` schema
for an attached workspace: its own patch (`attached-bash-no-agent-tools`) adds the same line to the
`command` field. The note may be wrong when the output only quotes `name: not found` (a grepped
log) or when a system command missing from the sandbox shares the bare name of an MCP tool
(`kubectl` and `kubectl_mcp_k8s`); its wording (« also a tool of this agent ») stays true then. The
note comes after the cap, so the result may pass `maxToolResultChars` by its length. A
`PostToolUse` hook that rewrites the output still gets the note appended to its version. The
description line adds about 110 characters: the stateless description passes 1024 (1083), as the
stateful one (1538) and the one with output references already did.

### The release

- Given a tag `v<package version>-snotra.<n>` on a commit of `snotra`
- When it is pushed
- Then the workflow checks the tag, this list, the types and the suites above, builds, and attaches
  `librechat-agents-<version>.tgz` to a release whose notes give its `sha512` integrity; a tag
  whose base differs from `package.json`, or outside `snotra`, fails; the list is checked from the
  upstream version the tag names, and the checkout keeps no token for the install scripts

Commit: `8a2fc532`, `3ca7c33a`, `1f18554b`, `ac1fdf3a` — Test: none outside the run itself (seen in its first release)

## 5. Commits that left

None yet. The LibreChat fork's postinstall patch had one more point, `summary-input-fit` (let the
summarizer drop some pruned messages when the whole history cannot fit): this fork falls back to
the pruned window instead, as upstream does, so it was not carried over (23/12/2026).

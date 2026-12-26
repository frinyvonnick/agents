import type { AggregatedHookResult, HookEvent } from '@/hooks/types';
import type { HumanInTheLoopConfig } from '@/types/hitl';
import { isBackgroundDenyMode } from '@/types/hitl';

/** The reason a PreToolUse call carries when one of its hooks failed or timed out. */
export const PRE_TOOL_USE_FAILURE_REASON =
  'Approval policy could not be evaluated';

/**
 * A PreToolUse hook that throws or runs past its timeout is an approval gate that could not
 * judge: the call it was asked about is denied, never left to the other hooks' decision.
 */
export function denyFailedPreToolUse(
  event: HookEvent,
  result: AggregatedHookResult
): void {
  if (event !== 'PreToolUse' || result.hasHookFailures !== true) {
    return;
  }
  if (result.decision !== 'deny') {
    result.reason = PRE_TOOL_USE_FAILURE_REASON;
  }
  result.decision = 'deny';
}

/** The result of a PreToolUse evaluation that rejected before any hook could answer. */
export function preToolUseFailureResult(
  reason: string = PRE_TOOL_USE_FAILURE_REASON
): AggregatedHookResult {
  return {
    decision: 'deny',
    reason,
    hasHookFailures: true,
    additionalContexts: [],
    injectedMessages: [],
    errors: [],
  };
}

/**
 * The direct-path fallback: a call resumed after an approval card in the foreground names the
 * resume, every other call reads the plain failure reason.
 */
export function directPreToolUseFailureResult(
  resumedAfterReview: boolean,
  humanInTheLoop: HumanInTheLoopConfig | undefined
): AggregatedHookResult {
  return preToolUseFailureResult(
    resumedAfterReview && !isBackgroundDenyMode(humanInTheLoop)
      ? 'Approval policy could not be evaluated on resume'
      : undefined
  );
}

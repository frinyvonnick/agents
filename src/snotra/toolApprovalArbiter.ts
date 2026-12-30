import type {
  HumanInTheLoopConfig,
  ToolApprovalArbiterRequest,
  ToolApprovalArbiterVerdict,
} from '@/types/hitl';
import type { AggregatedHookResult } from '@/hooks/types';

/** Past this delay, without `humanInTheLoop.arbiterTimeoutMs`, the arbiter's answer is ignored. */
export const DEFAULT_ARBITER_TIMEOUT_MS = 10_000;

const ARBITER_FAILURE_VERDICT: ToolApprovalArbiterVerdict = { decision: 'ask' };

/**
 * The arbiter is asked only about a fresh `ask` that no hook reserved for a human and whose card
 * would offer `approve`: an `allow` stands for a click on accept.
 */
export function shouldAskArbiter(
  humanInTheLoop: HumanInTheLoopConfig | undefined,
  hookResult: AggregatedHookResult,
  alreadyReviewed: boolean
): boolean {
  return (
    humanInTheLoop?.enabled === true &&
    humanInTheLoop.arbiter != null &&
    hookResult.decision === 'ask' &&
    hookResult.requiresHuman !== true &&
    (hookResult.allowedDecisions == null ||
      hookResult.allowedDecisions.includes('approve')) &&
    !alreadyReviewed
  );
}

function isVerdict(value: unknown): value is ToolApprovalArbiterVerdict {
  if (value == null || typeof value !== 'object') {
    return false;
  }
  const { decision, reason } = value as Record<string, unknown>;
  return (
    (decision === 'allow' || decision === 'ask') &&
    (reason === undefined || typeof reason === 'string')
  );
}

/**
 * Asks the configured arbiter. Fails closed: an error, a timeout or a malformed answer all give
 * `ask`, so the human approval card shows as it would without an arbiter.
 */
export async function askToolApprovalArbiter(
  humanInTheLoop: HumanInTheLoopConfig,
  request: ToolApprovalArbiterRequest
): Promise<ToolApprovalArbiterVerdict> {
  const arbiter = humanInTheLoop.arbiter;
  if (arbiter == null) {
    return ARBITER_FAILURE_VERDICT;
  }
  const controller = new AbortController();
  const timeoutMs =
    humanInTheLoop.arbiterTimeoutMs ?? DEFAULT_ARBITER_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(undefined);
    }, timeoutMs);
  });
  try {
    const answer: unknown = await Promise.race([
      arbiter(request, { signal: controller.signal }),
      expiry,
    ]);
    return isVerdict(answer) ? answer : ARBITER_FAILURE_VERDICT;
  } catch {
    return ARBITER_FAILURE_VERDICT;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * On resume, a call absent from the reviewed batch was allowed by the arbiter in the pass that
 * paused. If the arbiter does not allow it again, it is refused alone: pausing it again would
 * change the reviewed proposal and refuse the calls the human just approved.
 */
export const ARBITER_RESUME_REFUSAL_REASON =
  'The approval arbiter did not confirm this call on resume — failing closed';

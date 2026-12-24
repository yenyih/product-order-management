/** Calls a scenario can apply to. The marketplace mocks add theirs here. */
const TARGETS = [
  'token',
  'products',
  'create',
  'orders',
  'usage',
  'profile',
  'terminate',
  'balance',
  'mail',
];

/** Only `create` sends webhooks, so these fit no other target. */
const WEBHOOK_BEHAVIOURS = ['duplicate_webhook', 'webhook_before_response', 'no_webhook'];
const BEHAVIOURS = [
  'success',
  'timeout_after_accept',
  'rate_limited',
  'token_expired',
  ...WEBHOOK_BEHAVIOURS,
];
const FAIL = /^fail:\d{4}$/;
/** For `create`: the order is accepted, and its webhook reports this code. */
const ISSUE_FAIL = /^issue_fail:(?!0000)\d{4}$/;

export interface Scenario {
  target: string;
  behaviour: string;
  count?: number;
}

/** What the next calls should do. Each target has its own queue. */
export class Scenarios {
  private queues = new Map<string, { behaviour: string; left: number }[]>();

  /** Returns what is wrong with the scenario, if anything. */
  add({ target, behaviour, count = 1 }: Scenario): string | undefined {
    if (!TARGETS.includes(target)) return `target must be one of ${TARGETS.join(', ')}`;
    if (target === 'mail' && behaviour !== 'fail' && behaviour !== 'success') {
      return 'the target mail takes only fail or success';
    }
    const issueFail = ISSUE_FAIL.test(behaviour);
    const isMailFail = target === 'mail' && behaviour === 'fail';
    if (!BEHAVIOURS.includes(behaviour) && !FAIL.test(behaviour) && !issueFail && !isMailFail) {
      return `behaviour must be one of ${BEHAVIOURS.join(', ')}, fail:<code>, issue_fail:<code>`;
    }
    if ((WEBHOOK_BEHAVIOURS.includes(behaviour) || issueFail) && target !== 'create') {
      return `${behaviour} only fits the target create`;
    }
    if (!Number.isInteger(count) || count < 1) return 'count must be a whole number from 1';
    const queue = this.queues.get(target) ?? [];
    this.queues.set(target, [...queue, { behaviour, left: count }]);
  }

  /** The behaviour for this call of `target`. */
  take(target: string): string {
    const queue = this.queues.get(target);
    const next = queue?.[0];
    if (!next) return 'success';
    if (--next.left === 0) queue.shift();
    return next.behaviour;
  }

  clear(): void {
    this.queues.clear();
  }
}

/** Calls of the provider and the mail service that a scenario can apply to. */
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

/** A marketplace's calls, and what each can do. `fail` is an HTTP 500, as in an outage. */
const MARKETPLACE_TARGET =
  /^(shopee|lazada)\.(token|orders|refunds|products|finance|fulfil|chat|push|new_order)$/;
const MARKETPLACE_BEHAVIOURS = [
  'success',
  'fail',
  'rate_limited',
  'token_expired',
  'timeout_after_accept',
];
/** `refused`: the marketplace doesn't pass the message on, however often it is sent. */
const CHAT_BEHAVIOURS = [...MARKETPLACE_BEHAVIOURS, 'refused'];
/**
 * `refused`: the marketplace won't take the product or price, however often it is sent. `missing_sku`:
 * the reply to a new product leaves out one of its SKUs.
 */
const PRODUCT_BEHAVIOURS = [...MARKETPLACE_BEHAVIOURS, 'refused', 'missing_sku'];
/** For `lazada.fulfil`: the reply says nothing about one of the items. */
const FULFIL_BEHAVIOURS = [...MARKETPLACE_BEHAVIOURS, 'missing_result'];
/** `minimal_push`: only what a push can't do without, and none of its other fields. */
const PUSH_BEHAVIOURS = ['success', 'duplicate_webhook', 'no_webhook', 'minimal_push'];
/** For orders made with `create`. `large_ids` are above what a JavaScript number can hold. */
const NEW_ORDER_BEHAVIOURS = ['success', 'large_ids', 'not_digital'];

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
    const problem = MARKETPLACE_TARGET.test(target)
      ? marketplaceProblem(target, behaviour)
      : providerProblem(target, behaviour);
    if (problem) return problem;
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

function marketplaceProblem(target: string, behaviour: string): string | undefined {
  if (target === 'shopee.new_order' && behaviour === 'not_digital') {
    return 'Shopee does not say whether an item is digital';
  }
  const own: Record<string, string[]> = {
    'shopee.push': PUSH_BEHAVIOURS,
    'lazada.push': PUSH_BEHAVIOURS,
    'shopee.new_order': NEW_ORDER_BEHAVIOURS,
    'lazada.new_order': NEW_ORDER_BEHAVIOURS,
    'shopee.chat': CHAT_BEHAVIOURS,
    'lazada.chat': CHAT_BEHAVIOURS,
    'shopee.products': PRODUCT_BEHAVIOURS,
    'lazada.products': PRODUCT_BEHAVIOURS,
    'lazada.fulfil': FULFIL_BEHAVIOURS,
  };
  const known = own[target] ?? MARKETPLACE_BEHAVIOURS;
  return known.includes(behaviour) ? undefined : `behaviour must be one of ${known.join(', ')}`;
}

function providerProblem(target: string, behaviour: string): string | undefined {
  if (!TARGETS.includes(target)) {
    return `target must be one of ${TARGETS.join(', ')}, or a marketplace's, such as shopee.orders`;
  }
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
}

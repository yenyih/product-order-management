/* eslint-disable no-await-in-loop -- What is measured has to run by itself, one after the other. */
import { setTimeout as sleep } from 'node:timers/promises';
import { OrderLists } from '../../src/orders/order-lists.service.js';
import { ReportsService } from '../../src/reports/reports.service.js';
import { daysAgo } from './cases.js';
import type { Services } from './services.js';

type Outcome = { ms: number; error: string | null };

async function timed(work: () => Promise<unknown>): Promise<Outcome> {
  const started = performance.now();
  const error = await work().then(
    () => null,
    (reason: unknown) => String((reason as { body?: { code: string } }).body?.code ?? reason).slice(0, 120),
  );
  return { ms: performance.now() - started, error };
}

const said = (outcomes: Outcome[]) => {
  const good = outcomes.filter(({ error }) => !error).map(({ ms }) => ms);
  const range = good.length > 0 ? `${Math.min(...good).toFixed(0)} to ${Math.max(...good).toFixed(0)} ms` : 'none';
  const errors = outcomes.flatMap(({ error }) => error ?? []);
  return `${good.length} answered in ${range}${errors.length > 0 ? `, ${errors.length} refused: ${[...new Set(errors)].join('; ')}` : ''}`;
};

/**
 * What happens to the reports of a year, and to everyone else, while several are made. Some reports
 * are refused. An order list must not fail: resolves to those that did, in words.
 */
export async function measureReportsAtOnce({ api }: Services): Promise<string[]> {
  const failures: string[] = [];
  const reports = api.get(ReportsService, { strict: false });
  const orders = api.get(OrderLists, { strict: false });
  const year = { from: daysAgo(365), to: daysAgo(0) };
  console.log('\nReports of 366 days by day at the same time, and order lists asked for meanwhile:');
  for (const count of [1, 10, 20]) {
    const started = Array.from({ length: count }, () => timed(() => reports.profit(year, 'day')));
    let isOver = false;
    const lists: Outcome[] = [];
    const asking = (async () => {
      while (!isOver) {
        await sleep(50);
        lists.push(await timed(() => orders.list({ limit: 50 })));
      }
    })();
    const outcomes = await Promise.all(started);
    isOver = true;
    await asking;
    console.log(`- ${count} at once: ${said(outcomes)}. Order lists: ${said(lists)}`);
    const errors = lists.flatMap(({ error }) => error ?? []);
    if (errors.length > 0) {
      failures.push(
        `Order lists beside ${count} report(s): ${errors.length} of ${lists.length} failed: ${[...new Set(errors)].join('; ')}`,
      );
    }
  }
  return failures;
}

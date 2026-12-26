import { expect, it } from 'vitest';
import { targetOf } from './perf-check.js';

const SERVER = 'postgresql://esim:x@localhost:5433';

it('measures only the database "perf", also beside another one', () => {
  expect(targetOf({ DATABASE_URL: `${SERVER}/esim` }).href).toBe(`${SERVER}/perf`);
  expect(targetOf({ PERF_DATABASE_URL: `${SERVER}/perf` }).href).toBe(`${SERVER}/perf`);
  for (const name of ['esim', 'perf2', 'PERF', 'perf/x', '']) {
    const env = { PERF_DATABASE_URL: `${SERVER}/${name}`, DATABASE_URL: `${SERVER}/perf` };
    expect(() => targetOf(env), name).toThrow('has to name the database "perf"');
  }
  expect(() => targetOf({})).toThrow();
});

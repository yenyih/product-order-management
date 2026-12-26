// `pnpm perf:check` measures the SQL that the services send, against 500,000 order items. It makes a
// database of its own, "perf", on the server of PERF_DATABASE_URL or else of DATABASE_URL, and drops
// it at the end. Options: --keep leaves it there (a few GB), --reuse takes the one that was kept.
//
// The services are TypeScript with decorators, which Node can't load by itself. See package.json.
const { perfCheck } = (await import(
  new URL('../apps/api/test/perf/perf-check.ts', import.meta.url).href
)) as { perfCheck: (args: string[]) => Promise<boolean> };

process.exit((await perfCheck(process.argv.slice(2))) ? 0 : 1);

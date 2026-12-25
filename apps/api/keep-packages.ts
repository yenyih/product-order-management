// For the Docker images: `node keep-packages.ts <folder> [package...]` deletes from the folder's
// node_modules, made by `pnpm deploy`, all that its own dependencies and the named packages don't
// need. `pnpm deploy --prod` isn't enough: it keeps what Prisma's command line needs, which is most
// of the image, because @prisma/client may use that command line.
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

const [folder = '.', ...named] = process.argv.slice(2);
const root = join(realpathSync(folder), 'node_modules');
const store = join(root, '.pnpm');
const { dependencies } = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as {
  dependencies: Record<string, string>;
};
const roots = new Set([...Object.keys(dependencies), ...named]);
/** Packages that can use these work without them. */
const optional = new Set(['prisma', 'typescript'].filter((name) => !roots.has(name)));

/** The names of the packages in a node_modules folder. */
const packagesIn = (modules: string) =>
  readdirSync(modules)
    .filter((name) => !name.startsWith('.'))
    .flatMap((name) =>
      name.startsWith('@') ? readdirSync(join(modules, name)).map((own) => `${name}/${own}`) : [name],
    );
/** The node_modules folder that a package and its dependencies are in. */
const homeOf = (path: string, name: string) =>
  name.startsWith('@') ? dirname(dirname(path)) : dirname(path);

const kept = new Set<string>();
const visit = (modules: string, names: string[]): void => {
  for (const name of names) {
    const link = join(modules, name);
    if (optional.has(name) || !existsSync(link)) continue;
    const home = homeOf(realpathSync(link), name);
    if (kept.has(home)) continue;
    kept.add(home);
    if (home.startsWith(store)) visit(home, packagesIn(home));
  }
};
visit(root, [...roots]);

for (const name of packagesIn(root)) {
  if (!roots.has(name)) rmSync(join(root, name), { recursive: true });
}
for (const entry of readdirSync(store)) {
  if (!kept.has(join(store, entry, 'node_modules'))) {
    rmSync(join(store, entry), { recursive: true, force: true });
  }
}

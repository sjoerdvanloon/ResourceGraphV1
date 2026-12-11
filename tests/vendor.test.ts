// The distribution test (ArchitectureV1 rule 7, after LibraryTrackerV1's): every shared module comes from a vendored
// archive whose sha512 matches the receipt, package.json and the lockfile point at that archive, the installed version
// is the receipt's, and no module of the owner comes from Git or a registry.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url));
const json = (path: string) => JSON.parse(read(path).toString('utf8'));

interface ReceiptEntry { name: string; repository: string; version: string; commit: string; archive: string; integrity: string }

test('every vendored module matches its receipt, package.json, the lockfile and what is installed', () => {
  const receipt = json('vendor/shared-modules-source.json') as { packages: ReceiptEntry[] };
  const pkg = json('package.json') as { dependencies: Record<string, string> };
  const lock = json('package-lock.json') as { packages: Record<string, { version?: string; integrity?: string }> };
  assert.ok(receipt.packages.length >= 1);
  for (const entry of receipt.packages) {
    assert.match(entry.commit, /^[0-9a-f]{40}$/, `${entry.name}: full commit`);
    assert.match(entry.repository, /^https:\/\/github\.com\/sjoerdvanloon\//, `${entry.name}: repository`);
    const integrity = `sha512-${createHash('sha512').update(read(entry.archive)).digest('base64')}`;
    assert.equal(integrity, entry.integrity, `${entry.name}: archive hash`);
    assert.equal(pkg.dependencies[entry.name], `file:${entry.archive}`, `${entry.name}: package.json`);
    const locked = lock.packages[`node_modules/${entry.name}`];
    assert.equal(locked?.version, entry.version, `${entry.name}: lockfile version`);
    assert.equal(locked?.integrity, entry.integrity, `${entry.name}: lockfile integrity`);
    const installed = json(`node_modules/${entry.name}/package.json`) as { version: string };
    assert.equal(installed.version, entry.version, `${entry.name}: installed version`);
  }
});

test('no module of the owner comes from Git, a registry or an archive without a receipt', () => {
  const receipt = json('vendor/shared-modules-source.json') as { packages: ReceiptEntry[] };
  const pkg = json('package.json') as { dependencies: Record<string, string>; devDependencies?: Record<string, string> };
  const own = Object.entries({ ...pkg.dependencies, ...pkg.devDependencies }).filter(([name]) => name.startsWith('@sjoerdvanloon/') || name === 'feedback-kit');
  for (const [name, spec] of own) {
    assert.match(spec, /^file:vendor\/.+\.tgz$/, `${name}: a vendored archive, not ${spec}`);
    assert.ok(receipt.packages.some((p) => p.name === name), `${name}: in the receipt`);
  }
});

#!/usr/bin/env node
/**
 * Snotra: refuses a branch where a commit added since the upstream base is
 * missing from UPSTREAM.md. Commits that touch UPSTREAM.md or this check alone
 * are exempt. Usage: node scripts/snotra-upstream.mjs [base] (default v4.2.31).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const base = process.argv[2] ?? 'v4.2.31';
const exempt = new Set(['UPSTREAM.md', 'scripts/snotra-upstream.mjs']);
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

const carnet = readFileSync('UPSTREAM.md', 'utf8');
const commits = git('rev-list', '--no-merges', `${base}..HEAD`)
  .split('\n')
  .filter(Boolean);
const missing = commits.filter((sha) => {
  const files = git(
    'diff-tree',
    '--no-commit-id',
    '--name-only',
    '-r',
    sha
  ).split('\n');
  if (files.every((file) => exempt.has(file))) return false;
  return !carnet.includes(`\`${sha.slice(0, 8)}\``);
});
if (missing.length > 0) {
  for (const sha of missing)
    console.error(
      `UPSTREAM.md misses ${git('log', '-1', '--format=%h %s', sha)}`
    );
  process.exit(1);
}
console.log(
  `UPSTREAM.md lists the ${commits.length} commits added since ${base}.`
);

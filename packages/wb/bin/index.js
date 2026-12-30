#!/usr/bin/env bun

const supported = process.versions.bun
  ? globalThis.Bun.semver.satisfies(process.versions.bun, '>=1.5.0')
  : Number(process.versions.node.split('.')[0]) >= 26;
if (!supported) {
  throw new Error('wb requires Node.js >= 26 or Bun >= 1.5.0.');
}

if (process.argv[2] === 'dotenv' && process.argv[3] === '--') {
  // Everything after `--` is the command, so no parser has to be loaded. This fast path skips dist/index.js and
  // therefore starts automatic GC through the dependency-free bundle.
  const { startAutoGcIfDue } = await import('../dist/gc.js');
  startAutoGcIfDue('dotenv');
  const { runDotenvCommand } = await import('./dotenv.js');
  runDotenvCommand(process.argv.slice(4));
} else {
  await import('../dist/index.js');
}

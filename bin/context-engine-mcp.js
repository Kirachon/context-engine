#!/usr/bin/env node
/**
 * Launch the compiled ESM server in the current process. Module resolution is
 * relative to this installed package, while the workspace remains the caller's
 * cwd (or the explicit --workspace). No child process or TypeScript loader is
 * needed for a distribution build.
 */
import { existsSync } from 'node:fs';

const mainScript = new URL('../dist/index.js', import.meta.url);
if (!existsSync(mainScript)) {
  console.error('Context Engine build not found. In a source checkout, run npm install and npm run build first.');
  process.exitCode = 1;
} else {
  await import(mainScript.href);
}

#!/usr/bin/env node
/**
 * Opt-in host adapter. Capture only the identity of one already recorded run.
 * It cannot read a plan, execute tools, or advance/approve any work.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { legacyCheckpointScope } from '../dist/mcp/services/legacyPlanCheckpoint.js';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const LABEL = /^[a-zA-Z0-9_-]{1,120}$/;
const LIMIT = 128 * 1024;
const die = () => { throw new Error('Invalid checkpoint configuration, receipt, or hook event.'); };
const object = v => !!v && typeof v === 'object' && !Array.isArray(v);

function options(args) {
  const [mode, ...pairs] = args;
  if (!['capture', 'resume', 'claude'].includes(mode) || pairs.length % 2) die();
  const opts = {};
  for (let i = 0; i < pairs.length; i += 2) {
    const key = pairs[i];
    if (!['--workspace', '--store', '--plan', '--slot', '--server'].includes(key) || Object.hasOwn(opts,key)) die();
    opts[key] = pairs[i+1];
  }
  const { '--workspace': workspace, '--store': store, '--plan': plan, '--slot': slot, '--server': server = 'context-engine' } = opts;
  if (![workspace, store].every(v => typeof v === 'string' && path.isAbsolute(v)) ||
      ![plan, slot, server].every(v => typeof v === 'string' && LABEL.test(v))) die();
  return {mode, workspace, store, plan, slot, server};
}

function authorizedDir(directory) {
  const st = fs.lstatSync(directory);
  if (!st.isDirectory() || st.isSymbolicLink()) die();
  if (process.platform !== 'win32' && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)) die();
  return fs.realpathSync.native(directory);
}

function target(opts, event) {
  if (typeof event.cwd !== 'string' || !path.isAbsolute(event.cwd)) return null;
  const workspace = fs.realpathSync.native(opts.workspace);
  if (!fs.statSync(workspace).isDirectory() || path.relative(workspace, fs.realpathSync.native(event.cwd)) !== '') return null;
  const store = authorizedDir(opts.store);
  const relative = path.relative(workspace, store);
  if (relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) die();
  const key = createHash('sha256').update(JSON.stringify([
    'ce-session-pin-v1', legacyCheckpointScope(workspace), opts.slot, opts.server, opts.plan,
  ])).digest('hex');
  return {key, store, file: path.join(store, 'ce-' + key + '.pin')};
}

function readPin({file, key}) {
  let fd;
  try {
    let entry;
    try { entry = fs.lstatSync(file); }
    catch (err) { if (err.code === 'ENOENT') return null; throw err; }
    // Pre-check the entry even where O_NOFOLLOW is unavailable.
    if (!entry.isFile() || entry.isSymbolicLink()) die();
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.dev !== entry.dev || st.ino !== entry.ino || st.size !== 102 ||
        (process.platform !== 'win32' && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0))) die();
    const buf = Buffer.alloc(103);
    if (fs.readSync(fd, buf, 0, buf.length, 0) !== 102) die();
    const line = buf.toString('latin1', 0, 102);
    const run = line.slice(65, 101);
    if (!UUID.test(run) || line !== key + ':' + run + '\n') die();
    return run;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function pin(t, run) {
  const previous = readPin(t);
  if (previous === run) return;
  if (previous !== null) die(); // Never let a late tool result replace a run.
  const temp = path.join(t.store, '.ce-pin-' + randomUUID() + '.tmp');
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, t.key + ':' + run + '\n'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    // Atomic create-only publication. Concurrent independent writers cannot overwrite.
    try { fs.linkSync(temp, t.file); }
    catch (err) { if (err.code !== 'EEXIST' || readPin(t) !== run) throw err; }
  } finally { fs.unlinkSync(temp); }
}

function observedRun(result, plan) {
  // MCP's CallToolResult or a host's documented text / content block serialization.
  if (object(result) && Object.hasOwn(result, 'isError') && result.isError !== false) return null;
  let value = object(result) && Array.isArray(result.content) ? result.content : result;
  if (Array.isArray(value)) {
    if (value.length !== 1 || value[0]?.type !== 'text') return null;
    value = value[0].text;
  }
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return object(value) && (value.progress === undefined || value.progress?.plan_id === plan) && value.success === true && typeof value.run_id === 'string' && UUID.test(value.run_id) ? value.run_id : null;
}

async function main() {
  const opts = options(process.argv.slice(2));
  let size = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > LIMIT) die();
    chunks.push(chunk);
  }
  const event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!object(event)) die();
  const capture = opts.mode === 'capture' || (opts.mode === 'claude' && event.hook_event_name === 'PostToolUse');
  if (capture) {
    const tools = ['view_progress', 'start_step', 'complete_step', 'fail_step'].map(n => 'mcp__' + opts.server + '__' + n);
    if (!tools.includes(event.tool_name) || !object(event.tool_input) || event.tool_input.plan_id !== opts.plan) return;
    const run = observedRun(event.tool_response, opts.plan);
    if (!run || (event.tool_input.expected_run_id !== undefined && event.tool_input.expected_run_id !== run)) return;
    const t = target(opts, event);
    if (t) pin(t, run);
    return;
  }
  if (opts.mode === 'claude' && (event.hook_event_name !== 'SessionStart' || !['startup', 'resume', 'compact'].includes(event.source))) return;
  const t = target(opts, event);
  const run = t && readPin(t);
  if (!run) return;
  const args = {plan_id:opts.plan, expected_run_id:run};
  // A request, not an assertion of current progress. Always use the host's existing MCP access.
  const out = opts.mode === 'resume' ? {name:'view_progress', arguments:args} : {
    hookSpecificOutput: {
      hookEventName:'SessionStart',
      additionalContext:'Before resuming the opted-in Context Engine plan, call mcp__' + opts.server +
        '__view_progress with ' + JSON.stringify(args) +
        '. This is only a pointer. Require success, matching run_id, and checkpoint.review_before_editing. Recheck workspace, branch, diff, approvals and tests before any edit; do not advance an old or held run.',
    },
  };
  process.stdout.write(JSON.stringify(out) + '\n');
}
main().catch(() => {
  // Never echo event text, private paths, a transcript reference, or arbitrary filesystem errors.
  process.stderr.write('Context Engine: checkpoint unavailable. No progress or approval was changed; use explicit plan recovery.\n');
  process.exitCode = 1;
});

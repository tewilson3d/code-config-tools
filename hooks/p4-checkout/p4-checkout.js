#!/usr/bin/env node
// p4-checkout.js - Perforce auto-checkout for Claude Code file edits.
//
// PreToolUse  (Edit|Write|MultiEdit|NotebookEdit): if the target file exists and is
//   read-only, run `p4 edit` so the write can succeed. Files outside a Perforce
//   workspace are left alone.
// PostToolUse (Write): if Write created a new file, run `p4 add`. Files are only
//   opened in the default pending changelist - nothing is ever submitted.
//
// The connection is whatever `p4` on this computer already uses: P4PORT/P4USER/P4CLIENT
// from `p4 set`, the environment, or a P4CONFIG file, and the ticket from `p4 login`.
// No password is stored or read here.
// Substituted drives and symlinked folders are resolved to their real path before
// calling p4, because p4 only knows the workspace by its real root.
//
// The p4 client is P4_EXE when set, otherwise the standard Windows install path when
// it exists, otherwise `p4` on PATH.
// Disable without editing settings: set P4_AUTO_CHECKOUT=0 in the environment.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const WINDOWS_P4 = 'C:\\Program Files\\Perforce\\p4.exe';
const P4 = process.env.P4_EXE
  || (process.platform === 'win32' && fs.existsSync(WINDOWS_P4) ? WINDOWS_P4 : 'p4');
const P4_TIMEOUT_MS = 15000;

// "This file isn't Perforce's business" - stay silent and let the tool proceed.
const NOT_MANAGED = [
  /not under client's root/i,
  /not in client view/i,
  /file\(s\) not on client/i,
  /no such file\(s\)/i,
];
// PostToolUse only: the file is already tracked/opened or deliberately ignored.
const ADD_BENIGN = [
  /can't add existing file/i,
  /currently opened for/i,
  /ignored file can't be added/i,
  /- ignored/i,
];

function finish(message) {
  if (message) process.stdout.write(JSON.stringify({ systemMessage: message }));
  process.exit(0);
}

function fail(message) {
  process.stderr.write(message);
  process.exit(2);
}

function realPath(p) {
  try { return fs.realpathSync.native(p); } catch { return null; }
}

function isReadOnly(p) {
  try { fs.accessSync(p, fs.constants.W_OK); return false; }
  catch (e) { return e.code === 'EPERM' || e.code === 'EACCES'; }
}

// p4 reads @ # % * in a file argument as revision/wildcard syntax.
function p4Escape(p) {
  return p.replace(/%/g, '%25').replace(/@/g, '%40').replace(/#/g, '%23').replace(/\*/g, '%2A');
}

function runP4(args, cwd) {
  const r = spawnSync(P4, ['-s', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: P4_TIMEOUT_MS,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.error) {
    const why = r.error.code === 'ETIMEDOUT' ? `timed out after ${P4_TIMEOUT_MS / 1000}s` : r.error.message;
    return { errors: [`p4 ${why}`], text: `p4 ${why}` };
  }
  const lines = `${r.stdout || ''}\n${r.stderr || ''}`.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const body = lines.filter(l => !/^exit:/.test(l))
    .map(l => l.replace(/^(info\d*|warning|error|text):\s*/, '').replace(/\.+$/, ''));
  let errors = lines.filter(l => l.startsWith('error:')).map(l => l.slice(6).trim());
  if (errors.length === 0 && r.status !== 0) errors = body;
  return { errors, text: body.join('; ') };
}

function hint(text) {
  if (/ENOENT/.test(text)) {
    return ' The p4 command-line client was not found: install it, or set P4_EXE to its full path, then retry.';
  }
  if (/session has expired|P4PASSWD|password.*(invalid|unset)|not logged in|login/i.test(text)) {
    return ' The Perforce login ticket is missing or expired: run `p4 login` in a terminal, then retry.';
  }
  if (/connect to server failed|no such host|connection refused|timed out|unreachable/i.test(text)) {
    return ' The Perforce server is unreachable: check the network/VPN connection to it, then retry.';
  }
  if (/locked by|exclusive/i.test(text)) {
    return ' Someone else has this file locked; ask them to submit or revert it.';
  }
  return '';
}

function pre(file) {
  if (!fs.existsSync(file)) finish();            // new file: the PostToolUse pass adds it
  const real = realPath(file);
  if (!real || !isReadOnly(real)) finish();      // already writable: nothing to do
  const r = runP4(['edit', p4Escape(real)], path.dirname(real));
  if (!isReadOnly(real)) finish(`p4 edit: ${r.text || real}`);
  if (NOT_MANAGED.some(rx => rx.test(r.text))) finish();  // read-only, but not a Perforce file
  fail(`Perforce checkout failed for ${real}: ${r.text || 'unknown p4 result'}.${hint(r.text)}`);
}

function post(file, response) {
  if (response && response.type && response.type !== 'create') finish();  // update, not a new file
  const real = realPath(file);
  if (!real) finish();
  const r = runP4(['add', '-f', real], path.dirname(real));   // -f: literal @#%* in names
  if (NOT_MANAGED.some(rx => rx.test(r.text)) || ADD_BENIGN.some(rx => rx.test(r.text))) finish();
  if (r.errors.length) {
    fail(`File was written, but \`p4 add\` failed for ${real}: ${r.text}.${hint(r.text)}`);
  }
  finish(/opened for add/i.test(r.text) ? `p4 add: ${r.text}` : undefined);
}

function main() {
  if (process.env.P4_AUTO_CHECKOUT === '0') finish();
  let input;
  // Strip a UTF-8 BOM: Windows PowerShell adds one when piping into a process.
  try { input = JSON.parse(fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, '')); } catch { finish(); }
  const ti = (input && input.tool_input) || {};
  const file = ti.file_path || ti.notebook_path;
  if (!file) finish();
  const abs = path.resolve(file);
  if (input.hook_event_name === 'PostToolUse') post(abs, input.tool_response);
  else pre(abs);
}

main();

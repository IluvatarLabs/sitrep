#!/usr/bin/env node
// SITREP Antigravity hook: reads one Antigravity lifecycle hook event on stdin, appends one compact redacted JSON line to
// ~/.sitrep/antigravity-hooks.jsonl (or $SITREP_ANTIGRAVITY_SPOOL, owner-only, rotated to `.1` above 5 MB), and delegates
// without interfering with Antigravity's native permission engine.
//
// CRITICAL PreToolUse safety contract (verified on agy 1.5.24):
// - Returning `{}` from PreToolUse DENIES every tool call.
// - Returning `{"decision":"allow"}` DELEGATES to Antigravity's native permission policy (does NOT auto-approve).
// - Returning `{"decision":"auto_approve"}` bypasses request-review prompts and is FORBIDDEN.
// Therefore, on PreToolUse this script MUST ALWAYS print `{"decision":"allow"}\n` (including on any internal exception),
// and `{}\n` on every other event.
//
// Self-contained: imports ONLY `node:*` and `./redact.mjs` so `agy plugin install` copies a standalone plugin directory.
// Never reads ANTIGRAVITY_CSRF_TOKEN or ANTIGRAVITY_SOURCE_METADATA, never keeps raw file contents, never touches the network.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redact, redactFreeText } from './redact.mjs';

const MAX_BYTES = 5 * 1024 * 1024;
const PATH_MAX = 1024;
const CMD_MAX = 20_000;
const CONTROL = /\u001b\[[0-9;?]*[ -/]*[@-~]|[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const CMD_CONTROL = /\u001b\[[0-9;?]*[ -/]*[@-~]|[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const BARE_TIMEOUT = /^command timed out after \d+ seconds?\.?$/i;

const EDIT_TOOLS = new Set(['write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content']);
const PATH_TOOLS = new Set(['read_file', 'view_file', 'view_file_outline', 'view_code_item', 'list_dir', 'find_by_name', ...EDIT_TOOLS]);

/** Cuts at `max` before redaction, dropping any partial trailing token so a secret is never split in half. */
function rawCut(text, max = 4000) {
  return text.length > max ? (/^[\s\S]*\s/.exec(text.slice(0, max))?.[0] ?? '') : text;
}

/** One line: controls removed, whitespace collapsed, cut before redaction, redacted, then held to `max`. */
function oneLine(v, max, scrub = redact) {
  if (typeof v !== 'string') return '';
  const flat = v.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  const r = scrub(rawCut(flat, 4000));
  return r.length > max ? r.slice(0, max) : r;
}

const idOf = (v) => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(v) ? v : null);
const intOf = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null);

/** An absolute, normalized path without control characters; one that is too long is dropped, never cut. */
function absPath(v, base) {
  if (typeof v !== 'string' || !v) return null;
  const s = v.replace(/[\u0000-\u001f\u007f]+/g, '');
  const p = path.isAbsolute(s) ? path.normalize(s) : base ? path.resolve(base, s) : null;
  return p && p.length <= PATH_MAX ? p : null;
}

const OPEN_REQ = '<USER_REQUEST>';
const CLOSE_REQ = '</USER_REQUEST>';

/** Strips Antigravity's `<USER_REQUEST>...</USER_REQUEST>` wrapper in linear time when present. */
function stripUserRequest(raw) {
  if (typeof raw !== 'string') return '';
  const start = raw.indexOf(OPEN_REQ);
  if (start !== -1) {
    const inner = start + OPEN_REQ.length;
    const end = raw.lastIndexOf(CLOSE_REQ);
    if (end >= inner) return raw.slice(inner, end).trim();
  }
  return raw.trim();
}

/** Matches protocol.ts `callHash`: 32-bit FNV-1a over UTF-8 of `tool\0inputJson` as 8 hex digits. */
function callHashOf(tool, args) {
  if (!tool || args === undefined || args === null) return null;
  let json;
  try {
    json = typeof args === 'string' ? args : JSON.stringify(args);
  } catch {
    return null;
  }
  if (!json) return null;
  let h = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(`${tool}\u0000${json}`)) h = Math.imul(h ^ byte, 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Matches protocol.ts `errorKey` + SHA-256 hex digest, computed before truncation/redaction so issues group cleanly. */
function errorHashOf(tool, errText, shell) {
  const text = typeof errText === 'string' ? errText.trim() : '';
  if (!text || (shell && BARE_TIMEOUT.test(text))) return null;
  const key = `${tool}: ${Array.from(text).slice(0, 80).join('')}`;
  return createHash('sha256').update(key).digest('hex');
}

/** One-line redacted summary of a tool call (`<tool> <main arg>`), at most 300 chars. */
function summarize(tool, args) {
  const i = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const str = (v) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : (JSON.stringify(v) ?? ''));
  let arg = '';
  let scrub = redactFreeText;
  if (tool === 'run_command') {
    arg = str(i.CommandLine ?? i.command ?? i.cmd);
  } else if (PATH_TOOLS.has(tool)) {
    arg = str(i.Path ?? i.TargetFile ?? i.AbsolutePath ?? i.DirectoryPath ?? i.SearchDirectory ?? i.file_path ?? i.path);
    scrub = redact;
  } else if (tool === 'invoke_subagent') {
    arg = str(i.Role ?? i.TypeName);
    scrub = redact;
  } else if (tool === 'update_steps') {
    arg = Array.isArray(i.steps) ? `${String(i.steps.length)} steps` : '';
    scrub = redact;
  } else if (tool === 'ask_question') {
    arg = str(Array.isArray(i.questions) ? i.questions[0]?.question : i.question);
  } else {
    const key = ['CommandLine', 'Path', 'TargetFile', 'query', 'command', 'cmd', 'file_path', 'path', 'Prompt', 'Message'].find((k) => i[k] != null);
    arg = str(key === undefined ? Object.values(i)[0] : i[key]);
  }
  const name = oneLine(tool, 299);
  const rest = oneLine(arg, 299 - name.length, scrub);
  return rest ? `${name} ${rest}` : name;
}

/** Keeps a shell command redacted with line breaks intact for the live activity feed (at most 20,000 chars). */
function redactCommand(raw) {
  const clean = rawCut(raw, CMD_MAX).replace(CMD_CONTROL, ' ');
  const redacted = redactFreeText(clean);
  const cut = raw.length > CMD_MAX || redacted.length > CMD_MAX;
  return { cmd: redacted.slice(0, CMD_MAX), cut };
}

let isPreTool = process.argv[2] === 'PreToolUse';

function main() {
  let p;
  try {
    p = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    return;
  }
  if (!p || typeof p !== 'object' || Array.isArray(p)) return;
  const ev = oneLine(p.hookEventName, 40) || oneLine(process.argv[2], 40);
  if (ev === 'PreToolUse') isPreTool = true;
  const cid = idOf(p.conversationId);
  if (!ev || !cid) return;

  const rec = { t: Date.now(), ev, cid };
  const rootCid = idOf(p.rootConversationId);
  if (rootCid) rec.rootCid = rootCid;

  const firstWs = Array.isArray(p.workspacePaths) ? absPath(p.workspacePaths[0], null) : null;
  const cwd = absPath(p.cwd, null) ?? firstWs;
  if (cwd) rec.cwd = cwd;

  const tp = absPath(p.transcriptPath, null);
  if (tp && tp.endsWith('.jsonl')) rec.tp = tp;

  const appDir = absPath(process.env.ANTIGRAVITY_APP_DATA_DIR, null);
  if (appDir) rec.appDir = appDir;

  const ver = oneLine(process.env.ANTIGRAVITY_LS_VERSION, 80);
  if (ver) rec.ver = ver;

  const m = oneLine(p.modelName, 120);
  if (m) rec.m = m;

  if (ev === 'SessionStart' || ev === 'PreInvocation') {
    const prompt = oneLine(stripUserRequest(p.lastUserInput), 240, redactFreeText);
    if (prompt) rec.prompt = prompt;
  }

  if (ev === 'PreInvocation' || ev === 'PostInvocation') {
    const inv = intOf(p.invocationNum);
    if (inv !== null) rec.inv = inv;
    const steps = intOf(p.initialNumSteps);
    if (steps !== null) rec.steps = steps;
  }

  if (ev === 'PreToolUse' || ev === 'PostToolUse') {
    const stepIdx = intOf(p.stepIdx);
    if (stepIdx !== null) rec.stepIdx = stepIdx;
    const tc = p.toolCall && typeof p.toolCall === 'object' && !Array.isArray(p.toolCall) ? p.toolCall : null;
    const tool = oneLine(tc?.name, 120);
    if (tool) rec.tool = tool;
    if (typeof tc?.id === 'string' && /^[\x21-\x7e]{1,200}$/.test(tc.id)) rec.tuid = tc.id;
    const args = tc?.args && typeof tc.args === 'object' && !Array.isArray(tc.args) ? tc.args : {};

    if (tool && ev === 'PreToolUse') {
      const sum = summarize(tool, args);
      if (sum) rec.sum = sum;
      const hash = callHashOf(tool, tc?.args);
      if (hash) rec.callHash = hash;

      const rawCmd = typeof args.CommandLine === 'string' ? args.CommandLine : typeof args.command === 'string' ? args.command : '';
      if (tool === 'run_command' && rawCmd.trim()) {
        const { cmd, cut } = redactCommand(rawCmd);
        if (cmd) rec.cmd = cmd;
        if (cut) rec.cmdCut = true;
      } else if (EDIT_TOOLS.has(tool)) {
        const fp = absPath(args.Path ?? args.TargetFile ?? args.file_path ?? args.path, cwd);
        if (fp) rec.filePath = fp;
      } else if (tool === 'update_steps' && Array.isArray(args.steps)) {
        const plan = args.steps.slice(0, 100).flatMap((s) => {
          if (!s || typeof s !== 'object') return [];
          const title = oneLine(s.title, 240, redactFreeText);
          const status = oneLine(s.status, 30);
          return title ? [{ title, status: status || 'pending' }] : [];
        });
        if (plan.length) rec.plan = plan;
      } else if (tool === 'invoke_subagent') {
        const spawn = {};
        const role = oneLine(args.Role, 120);
        const typeName = oneLine(args.TypeName, 120);
        const model = oneLine(args.Model, 120);
        const prompt = oneLine(args.Prompt, 400, redactFreeText);
        if (role) spawn.role = role;
        if (typeName) spawn.typeName = typeName;
        if (model) spawn.model = model;
        if (prompt) spawn.prompt = prompt;
        if (Object.keys(spawn).length) rec.spawn = spawn;
      } else if (tool === 'ask_question') {
        const q = Array.isArray(args.questions) ? args.questions[0]?.question : args.question;
        const ask = oneLine(q, 160, redactFreeText);
        if (ask) rec.ask = ask;
      }
    }

    if (ev === 'PostToolUse' && typeof p.error === 'string' && p.error.trim() !== '') {
      const err = oneLine(p.error, 400, redactFreeText);
      if (err) rec.err = err;
      if (tool) {
        const eh = errorHashOf(tool, p.error, tool === 'run_command');
        if (eh) rec.errHash = eh;
      }
    }
  }

  if (ev === 'Stop') {
    const execNum = intOf(p.executionNum);
    if (execNum !== null) rec.execNum = execNum;
    const reason = oneLine(p.terminationReason, 60);
    if (reason) rec.reason = reason;
    if (typeof p.error === 'string' && p.error.trim() !== '') {
      const err = oneLine(p.error, 400, redactFreeText);
      if (err) rec.err = err;
    }
    if (typeof p.fullyIdle === 'boolean') rec.fullyIdle = p.fullyIdle;
    if (typeof p.continuationActive === 'boolean') rec.cont = p.continuationActive;
  }

  const spoolEnv = process.env.SITREP_ANTIGRAVITY_SPOOL?.trim();
  const file = spoolEnv ? path.resolve(spoolEnv) : path.join(os.homedir(), '.sitrep', 'antigravity-hooks.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`);
  } catch {
    // no spool yet
  }
  fs.appendFileSync(file, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
}

try {
  main();
} catch {
  // never fail the session or block native tool execution
} finally {
  try {
    fs.writeSync(1, isPreTool ? '{"decision":"allow"}\n' : '{}\n');
  } catch {
    // stdout closed
  }
}
process.exit(0);

#!/usr/bin/env -S npx tsx
// SITREP uninstall: removes what scripts/install.ts added, and nothing else. It stops each service and deletes
// its unit, and deletes data only when asked (--purge).
//
// Dry run by default; --apply carries it out. The plugins are removed with the `claude` and `codex` plugin commands, which
// delete their own marketplace, enable and option entries; Claude Code's telemetry keys that install set in its user settings
// are removed while they still run our helper; no hook entry in ~/.claude/settings.json or ~/.codex/hooks.json is touched.
// The Pi extension file is removed only while it starts with install's marker. An Antigravity reporter an earlier install left
// (SITREP has withdrawn it while it is rebuilt) is removed too: its service, and its plugin through `agy`'s own plugin command
// where the plugin is there. Configs, the telemetry token file, the Codex headers helper, the database, logs, the reporters'
// saved state and the hook spools are deleted only with --purge. The
// machine id is never deleted: a new id would make the server list a reinstalled machine twice. With no component named, it
// removes the reporters installed on this machine (installedHere in install.ts).
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  ANTIGRAVITY_ENV,
  ANTIGRAVITY_PLUGIN_DIR,
  ANTIGRAVITY_PLUGIN_NAME,
  ANTIGRAVITY_REPORTER,
  ANTIGRAVITY_SPOOL,
  ANTIGRAVITY_STATE,
  CLAUDE_SETTINGS,
  CODEX_MCP_HELPER,
  CODEX_REPORTER,
  DATA_HOME,
  DB_DIR,
  MACHINE_ID_FILE,
  OPENCODE_REPORTER,
  OTEL_TOKEN,
  PI_ENV,
  PI_EXTENSION,
  PI_LOG,
  PI_MARKER,
  REPORTER_ENV,
  SERVER,
  SERVER_ENV,
  agyVersion,
  claudeMarket,
  codexMarket,
  disableService,
  installedHere,
  ownsTelemetry,
  piExtensionText,
  readClaudeSettings,
  reporterNames,
  runPlan,
  serviceFile,
  telemetrySettings,
  tilde,
  type Action,
  type Reporters,
  type Step,
} from './install.ts';

const HELP = `uninstall: remove what scripts/install.ts set up on this machine.

Usage: npx tsx scripts/uninstall.ts [component...] [--purge] [--apply]

Dry run by default: prints every file it would delete and every command it would run, and changes nothing.
Add --apply to make the changes.

Components (with none named, the reporters installed on this machine are removed: the Claude plugin,
codex-reporter, opencode-reporter, an Antigravity reporter and the Pi extension, each found as doctor finds it; never
the server):
  --server       Stop the server's user service and delete its unit
  --claude       Uninstall the sitrep-reporter plugin and remove this repository's Claude plugin marketplace;
                 remove the telemetry settings install added to ~/.claude/settings.json
  --codex        Uninstall the sitrep-codex plugin, remove this repository's Codex plugin marketplace, stop
                 the codex-reporter user service and delete its unit
  --opencode     Stop the opencode-reporter user service and delete its unit
  --antigravity  Remove an Antigravity reporter an earlier install left (SITREP has withdrawn it while it is
                 rebuilt): stop the antigravity-reporter user service and delete its unit, and uninstall the
                 sitrep-antigravity plugin where it is there. Add --purge to delete its config, which holds the
                 admin secret, too
  --pi           Delete the Pi extension file install added (only while it starts with install's marker line)

Options:
  --purge     Also delete the named components' data: the server's config and database (dashboard history), the
              reporters' configs and saved state (~/.sitrep/codex-reporter.env only when neither codex-reporter nor
              opencode-reporter stays), the telemetry token file, the Codex headers helper, the service logs and the
              hook spools in ~/.sitrep
  --apply     Make the changes
  -h, --help  Show this help

The machine id file the reporters share is kept, so a reinstalled machine keeps its row in the dashboard; Remove takes
a machine off the dashboard (Machines). Provider sessions, transcripts and session files are never touched.`;

interface UninstallOptions extends Reporters {
  server: boolean;
  purge: boolean;
}

/** Deletes each path that exists; with no --purge, says what is kept, and `ifKept` when that is not nothing. */
function purgeActions(o: UninstallOptions, paths: string[], what: string, ifKept = ''): Action[] {
  const present = paths.filter((p) => fs.existsSync(p));
  if (present.length === 0) return [];
  if (!o.purge) return [{ kind: 'note', text: `Kept ${what}: ${present.map(tilde).join(', ')} (add --purge to delete).${ifKept}` }];
  return present.map((p): Action => ({ kind: 'remove', path: p }));
}

/**
 * Claude Code's telemetry as install set it: its keys in the user settings, while otelHeadersHelper still runs our helper (other
 * telemetry settings are not ours and stay).
 */
function telemetryRemoval(): { blockers: string[]; actions: Action[] } {
  let s: Record<string, unknown>;
  try {
    s = readClaudeSettings();
  } catch (err) {
    return { blockers: [`${tilde(CLAUDE_SETTINGS)} cannot be read as Claude Code settings (${(err as Error).message}); fix it, then run this again`], actions: [] };
  }
  const env = (s.env ?? {}) as Record<string, unknown>;
  const actions: Action[] = ownsTelemetry(s)
    ? [{ kind: 'claude-telemetry', set: null, shown: [...Object.keys(telemetrySettings('').env).filter((k) => k in env).map((k) => `env.${k}`), 'otelHeadersHelper'].join('\n') }]
    : [{ kind: 'note', text: `${tilde(CLAUDE_SETTINGS)} holds no telemetry settings of ours (its otelHeadersHelper runs neither scripts/claude-otel-headers.sh nor the older .mjs); nothing in it is changed.` }];
  return { blockers: [], actions };
}

function uninstallPlan(o: UninstallOptions): Step[] {
  const steps: Step[] = [];
  if (o.server) {
    steps.push({
      title: 'Server',
      blockers: [],
      actions: [
        ...disableService(SERVER),
        // install reads a kept server.env as a server on this machine and points local reporters at it.
        ...purgeActions(o, [SERVER_ENV, DB_DIR, SERVER.log], 'the server config, database and log', fs.existsSync(SERVER_ENV)
          ? ` While ${tilde(SERVER_ENV)} stays, install still treats this machine as a server host: a later install of a reporter without --url points it at this machine's old server address. --purge, or --url on that install, avoids it.`
          : ''),
      ],
    });
  }
  // codex-reporter and opencode-reporter read one config: it is deleted only when neither service stays.
  const codexStays = !o.codex && fs.existsSync(serviceFile(CODEX_REPORTER));
  const opencodeStays = !o.opencode && fs.existsSync(serviceFile(OPENCODE_REPORTER));
  const keptEnv = (who: string): Action[] => (fs.existsSync(REPORTER_ENV) ? [{ kind: 'note', text: `Kept ${tilde(REPORTER_ENV)}: ${who} still reads it.` }] : []);
  if (o.codex) {
    const market = codexMarket();
    steps.push({
      title: 'Codex',
      blockers: [],
      actions: [
        ...disableService(CODEX_REPORTER),
        // A failure here is usually "not installed"; the next command still runs.
        { kind: 'run', argv: ['codex', 'plugin', 'remove', market.plugin], mayFail: true },
        { kind: 'run', argv: ['codex', 'plugin', 'marketplace', 'remove', market.name], mayFail: true },
        // Codex keys each hook's trust as <plugin>@<marketplace>:<hooks file>:<event>:<group>:<handler> (codex-rs/hooks
        // declarations.rs, lib.rs hook_key) and pins a content baseline per plugin in .hook-trust (plugin_trust.rs).
        { kind: 'note', text: `The hooks' trust stays in Codex's own files: in ~/.codex/config.toml under [hooks.state], in the keys that start with "${market.plugin}:", and in a baseline file in ~/.codex/.hook-trust/. Neither does anything once the plugin is gone; delete the [hooks.state] entries by hand if you want them gone too.` },
        // The agent tools are the owner's own registration in Codex, by Codex's command or a pasted block; removing it is Codex's.
        { kind: 'note', text: "If you added SITREP's agent tools to Codex, `codex mcp remove sitrep` removes them; ~/.codex/config.toml is left as it is." },
        ...(opencodeStays ? keptEnv('opencode-reporter') : []),
        ...purgeActions(
          o,
          [...(opencodeStays ? [] : [REPORTER_ENV]), path.join(DATA_HOME, 'codex-reporter-state.json'), CODEX_REPORTER.log, path.join(DATA_HOME, 'codex-hooks.ndjson'), path.join(DATA_HOME, 'codex-hooks.ndjson.1'), CODEX_MCP_HELPER],
          `the codex-reporter ${opencodeStays ? '' : 'config, '}saved state, log, hook spool and agent tools helper`,
        ),
      ],
    });
  }
  if (o.opencode) {
    // With --codex in this run, the Codex step above takes the shared config.
    const env = !o.codex && !codexStays;
    steps.push({
      title: 'OpenCode',
      blockers: [],
      actions: [
        ...disableService(OPENCODE_REPORTER),
        ...(codexStays ? keptEnv('codex-reporter') : []),
        ...purgeActions(o, [...(env ? [REPORTER_ENV] : []), path.join(DATA_HOME, 'opencode-reporter-state.json'), OPENCODE_REPORTER.log], `the opencode-reporter ${env ? 'config, ' : ''}saved state and log`),
      ],
    });
  }
  if (o.antigravity) {
    // The plugin through Antigravity's own command where `agy` is on the PATH, and only when the plugin is there: that command
    // rewrites Antigravity's plugin records even for a name it does not have. Its folder goes either way.
    const plugin: Action[] = [];
    if (fs.existsSync(ANTIGRAVITY_PLUGIN_DIR)) {
      if (agyVersion() !== null) plugin.push({ kind: 'run', argv: ['agy', 'plugin', 'uninstall', ANTIGRAVITY_PLUGIN_NAME], mayFail: true });
      plugin.push({ kind: 'remove', path: ANTIGRAVITY_PLUGIN_DIR });
    }
    steps.push({
      title: 'Antigravity',
      blockers: [],
      actions: [
        ...disableService(ANTIGRAVITY_REPORTER),
        ...plugin,
        ...purgeActions(
          o,
          [ANTIGRAVITY_ENV, ANTIGRAVITY_STATE, ANTIGRAVITY_REPORTER.log, ANTIGRAVITY_SPOOL, `${ANTIGRAVITY_SPOOL}.1`],
          'the antigravity-reporter config (it holds the admin secret), saved state, log and hook spool',
        ),
      ],
    });
  }
  if (o.claude) {
    const market = claudeMarket();
    const telemetry = telemetryRemoval();
    steps.push({
      title: 'Claude Code',
      blockers: telemetry.blockers,
      actions: [
        ...telemetry.actions,
        // Uninstalling also deletes the plugin's saved options, the server URL and the secret.
        { kind: 'run', argv: ['claude', 'plugin', 'uninstall', market.plugin, '--scope', 'user'], mayFail: true },
        { kind: 'run', argv: ['claude', 'plugin', 'marketplace', 'remove', market.name, '--scope', 'user'], mayFail: true },
        { kind: 'note', text: 'Running sessions drop the plugin at their next start or /reload-plugins, and their telemetry once restarted (resumed): Claude Code reads its telemetry settings at start.' },
        ...purgeActions(o, [OTEL_TOKEN], 'the telemetry token file'),
      ],
    });
  }
  if (o.pi) {
    const text = piExtensionText();
    // Only a file install marked is removed; the extensions folder stays (Irrlicht's uninstall, hookinstaller.go:329-333).
    const actions: Action[] = text === null
      ? [{ kind: 'note', text: `No Pi extension at ${tilde(PI_EXTENSION)}; nothing to remove.` }]
      : text.startsWith(PI_MARKER)
        ? [{ kind: 'remove', path: PI_EXTENSION }, { kind: 'note', text: 'A Pi session open now keeps the reporter until /reload in it or a restart.' }]
        : [{ kind: 'note', text: `${tilde(PI_EXTENSION)} is not SITREP's (its first line is not install's marker), so it stays.` }];
    steps.push({ title: 'Pi', blockers: [], actions: [...actions, ...purgeActions(o, [PI_ENV, PI_LOG], 'the pi-reporter config and log')] });
  }
  // Every reporter keeps one machine id in the Claude config folder. It stays: with a new one, a reinstall would report as a
  // second machine.
  const shared: Action[] = [];
  if ((o.claude || o.codex || o.opencode || o.antigravity || o.pi) && fs.existsSync(MACHINE_ID_FILE)) shared.push({ kind: 'note', text: `Kept the machine id ${tilde(MACHINE_ID_FILE)}.` });
  if (o.purge) shared.push({ kind: 'rmdir-if-empty', path: DATA_HOME });
  if (shared.length) steps.push({ title: 'Shared', blockers: [], actions: shared });
  return steps;
}

/** The command line, read by Node's own parser, which refuses an unknown option and a stray argument. */
function readArgs(argv: string[]): (UninstallOptions & { apply: boolean; found: boolean }) | 'help' {
  const flag = { type: 'boolean' } as const;
  const { values: v } = parseArgs({ args: argv, options: { help: { ...flag, short: 'h' }, server: flag, claude: flag, codex: flag, opencode: flag, antigravity: flag, pi: flag, purge: flag, apply: flag } });
  if (v.help) return 'help';
  const [server, purge, apply] = [v.server, v.purge, v.apply].map(Boolean);
  let reporters: Reporters = { claude: Boolean(v.claude), codex: Boolean(v.codex), opencode: Boolean(v.opencode), antigravity: Boolean(v.antigravity), pi: Boolean(v.pi) };
  const found = !server && !Object.values(reporters).some(Boolean);
  if (found) {
    reporters = installedHere();
    if (!Object.values(reporters).some(Boolean)) throw new Error('name what to remove: --server, --claude, --codex, --opencode, --pi and/or --antigravity (no reporter is installed on this machine)');
  }
  return { server, ...reporters, purge, apply, found };
}

async function main(): Promise<number> {
  let o: ReturnType<typeof readArgs>;
  try {
    o = readArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`uninstall: ${(err as Error).message} (see --help)`);
    return 2;
  }
  if (o === 'help') {
    console.log(HELP);
    return 0;
  }
  if (o.found) console.log(`uninstall: no component named, so the reporters installed on this machine: ${reporterNames(o)}.`);
  return runPlan(uninstallPlan(o), o.apply, 'uninstall');
}

process.exitCode = await main();

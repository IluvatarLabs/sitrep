// What a reporter keeps across a restart, in one 0600 file of its own under ~/.sitrep: the last 100 deliveries acted on, so
// one handed over twice acts once (asks.ts AskChannel.acted), and each session's git base (git.ts readChanges). Moved out of
// codex-reporter's main.ts with its file a parameter, so opencode-reporter keeps its own the same way.
import fs from 'node:fs';
import path from 'node:path';

export interface Saved {
  acted: string[];
  gitBases: Record<string, string>;
  /** Writes the state over its file through a temporary one; a failure is logged, never thrown. */
  save(): void;
}

/**
 * The state saved in `file`, none when it is missing or unreadable. A failed save is logged with `log`, its line starting with
 * the reporter's `name` (`codex-reporter`), as Transport's lines do.
 */
export function loadSaved(file: string, log: (line: string) => void, name: string): Saved {
  const saved: Saved = { ...read(file), save };
  function save(): void {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(saved), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) {
      log(`${name}: could not save ${file}: ${(err as Error).message}`);
    }
  }
  return saved;
}

function read(file: string): Omit<Saved, 'save'> {
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Saved>;
    return {
      acted: Array.isArray(o.acted) ? o.acted.filter((x): x is string => typeof x === 'string').slice(-100) : [],
      gitBases: o.gitBases && typeof o.gitBases === 'object' ? Object.fromEntries(Object.entries(o.gitBases).filter(([, v]) => typeof v === 'string')) : {},
    };
  } catch {
    return { acted: [], gitBases: {} };
  }
}

// What a failed call's issue is keyed by. Pure and with no import, as the Claude plugin keeps a byte-identical copy beside its
// protocol.ts (npm run check:protocol); every other reporter imports this one.

/** A shell's timeout sentence with nothing else: it says nothing of what failed. */
const BARE_TIMEOUT = /^command timed out after \d+ seconds?\.?$/i;

/** Maximum error prefix inspected before normalization so long tool outputs stay O(1) while paths collapse before the 80-char cut. */
const ERROR_NORM_RAW = 512;

/**
 * Volatile tokens normalized before hashing so identical errors across paths, lines, times or runs group into one issue: the kinds
 * Sentry's grouping blanks (sentry/grouping/parameterization.py), and absolute paths. What names the fault stays: a quoted name or
 * relative path (`Cannot find module 'react-dom/client.js'`), an error code, a port that is not an ephemeral one.
 */
const ERROR_NORM: readonly (readonly [RegExp, string])[] = [
  [/\b\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<time>'],
  [/(?<![\d:])\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?![\d:])/g, '<time>'],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>'],
  [/(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?![\w.]\d)/g, '<ip>'],
  [/\b[A-Za-z]:\\(?:[^\s\\'"`<>|:]+\\)*[^\s\\'"`<>|:]+(?::\d+(?::\d+)?)?/g, '<path>'],
  [/(?<![\w.@:/~])(?:(?:file:\/\/)?\/[\w.@+-]+|(?<!['"`])~)(?:\/[\w.@+-]+)+(?::\d+(?::\d+)?)?/g, '<path>'],
  [/(?<![\w.:/'"`])\.\.?(?:\/[\w.@+-]+)+(?::\d+(?::\d+)?)?/g, '<path>'],
  [/(?<![\w.@:/'"`-])[\w.@-]+(?:\/[\w.@-]+)+\.[A-Za-z][A-Za-z0-9]{0,7}(?::\d+(?::\d+)?)?(?![\w+])/g, '<path>'],
  [/\bline\s+\d+(?:,\s*col(?:umn)?\s+\d+)?\b/gi, 'line <n>'],
  [/\(\d+,\s?\d+\)/g, '(<n>,<n>)'],
  [/:\d+:\d+\b/g, ':<n>:<n>'],
  [/(?<=\(eval\)|\bzsh|\.(?:py|[cm]?[jt]sx?|go|rs|rb|java|kt|cc?|cpp|h|sh|php|swift)):\d+(?=:)/g, ':<n>'],
  [/(?<=^|\s)\d+:\d+(?=\s)/g, '<n>:<n>'],
  [/:(?:3[2-9]|[4-6]\d)\d{3}\b/g, ':<port>'],
  [/\bpid[:=\s]+\d+\b/gi, 'pid <n>'],
  [/\b\d+(?:\.\d+)?(?:ms|[smh]| ?(?:milli)?seconds?| ?minutes?| ?hours?)\b(?: \d+(?:\.\d+)?(?:ms|[smh])\b)*/g, '<duration>'],
  [/\b(?:0x[0-9a-f]+|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,})\b/gi, '<hex>'],
  [/(?<![A-Za-z0-9])(?=[A-Za-z0-9]{10})(?=(?:[A-Za-z]+\d+){2}|(?:\d+[A-Za-z]+){2})[A-Za-z0-9]+/g, '<id>'],
  [/\b\d{6,}\b/g, '<n>'],
];

const TRACEBACK = 'Traceback (most recent call last):';

/**
 * What a failed command's output says of its fault, where it says it below text that begins alike whatever went wrong; null for any
 * other output. One with no message has the source line that raised it added.
 * - Python: the exception of its last traceback, the first line back at the margin after the frames (in an exception group, whose
 *   lines begin with `|`, after that). Its first line only: what the command printed next often follows with nothing between.
 * - pytest: its first `FAILED` or `ERROR` summary line, the file's path in dots, which keeps it from being masked; for a file that did
 *   not load, which that line only names, the error (`E`) above it.
 * - Node: the error between the place it was thrown, alone on its line, and the frames or the files that required it; a module it did not find by its file's name,
 *   as Node gives the whole path of one imported by a relative one.
 */
function faultOf(text: string): string | null {
  const said = (fault: string, source: string | undefined): string => (/^[\w.$]+$/.test(fault) && source !== undefined ? `${fault}: ${source.trim()}` : fault);
  const at = text.lastIndexOf(TRACEBACK);
  if (at >= 0) {
    const grouped = /^ *[|+] (?:Exception Group )?$/.test(text.slice(text.lastIndexOf('\n', at) + 1, at));
    const lines = text.slice(at + TRACEBACK.length).split('\n').slice(1).map((l) => (grouped ? l.replace(/^ +\| /, '') : l));
    const end = lines.findIndex((l) => /^\S/.test(l));
    if (end >= 0) return said(lines[end]!.trim(), lines.slice(0, end).reverse().find((l) => /[^\s^~]/.test(l)));
  }
  const summary = /^(FAILED|ERROR) ([^\s:]+\.py)(::.*| - .*|)$/m.exec(text);
  if (summary) return (summary[3] === '' && /^E {3}(\S.*)$/m.exec(text)?.[1]) || `${summary[1]!} ${summary[2]!.replace(/^(?:\.\.)?\/.*\//, '').replaceAll('/', '.')}${summary[3]!}`;
  const thrown = text.search(/^(?:node:|file:\/\/|\/|[A-Za-z]:\\)\S*:\d+$/m);
  if (thrown < 0) return null;
  const lines = text.slice(thrown).split('\n');
  const from = lines.findIndex((l) => /^(?:Uncaught )?[\w.$]*(?:Error|Exception)\b/.test(l));
  if (from < 0) return null;
  const frames = lines.findIndex((l, n) => n > from && /^(?:\s+at |Require stack:)/.test(l));
  return said(lines.slice(from, frames < 0 ? undefined : frames).join('\n').trim(), lines[1]).replace(/(Cannot find module ')\/[^'\n]*\//, '$1');
}

/**
 * What a failed call's issue is keyed by: its tool and what its error says of the fault (faultOf), to 160 characters, else its first
 * 80, with its volatile tokens (ERROR_NORM) collapsed so recurring failures group together. Null when the error is blank, or a shell's is
 * only the timeout sentence: such a call joins no issue. The reporter sends this key's SHA-256 as the row's `errorHash`, never
 * the key.
 */
export function errorKey(tool: string, error: string, shell: boolean): string | null {
  const text = error.trim();
  if (text === '' || (shell && BARE_TIMEOUT.test(text))) return null;
  const fault = faultOf(text);
  let norm = Array.from((fault ?? text).slice(0, 2 * ERROR_NORM_RAW)).slice(0, ERROR_NORM_RAW).join('').replace(/\s+/g, ' ');
  for (const [re, replacement] of ERROR_NORM) norm = norm.replace(re, replacement);
  return `${tool}: ${Array.from(norm).slice(0, fault === null ? 80 : 160).join('')}`;
}

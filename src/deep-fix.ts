/** Checks a proposed replacement before it may become a one-click commit. */

const MAX_FIX_LINES = 10
const MAX_FIX_CHARS = 2000
/** Control, bidirectional and zero-width characters can hide what a line does. */
const HIDDEN =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/

export interface Fix {
  startLine: number
  endLine: number
  code: string
}

const leading = (line: string): string => /^[ \t]*/.exec(line)![0]

/** Net opened brackets of each kind; a cut-off fix changes one of them. */
function bracketBalance(code: string): string {
  const count = (char: string): number => code.split(char).length
  return [
    ['(', ')'],
    ['[', ']'],
    ['{', '}']
  ]
    .map(([open, close]) => count(open) - count(close))
    .join()
}

/** Returns null for anything doubtful: the finding is useful without it. */
export function parseFix(
  raw: unknown,
  anchor: number,
  added: ReadonlyMap<number, string>,
  content: string
): Fix | null {
  if (raw === null || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  const startLine = Number(item.start_line)
  const endLine = Number(item.end_line)
  if (
    !Number.isSafeInteger(startLine) ||
    !Number.isSafeInteger(endLine) ||
    startLine > anchor ||
    endLine < anchor ||
    endLine - startLine >= MAX_FIX_LINES ||
    typeof item.code !== 'string' ||
    item.code.length > MAX_FIX_CHARS ||
    // GitHub inserts the text as it is, which would mix line endings.
    content.includes('\r')
  ) {
    return null
  }
  for (let line = startLine; line <= endLine; line++) {
    if (!added.has(line)) return null
  }
  const old = content.split('\n').slice(startLine - 1, endLine)
  let lines = item.code.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n')
  // Models often drop the indentation of a quoted fragment.
  const indent = leading(old[0])
  if (indent && leading(lines[0]) === '') {
    lines = lines.map(line => (line.trim() ? indent + line : ''))
  }
  const code = lines.join('\n')
  const before = old.join('\n')
  if (
    !code.trim() ||
    lines.length > MAX_FIX_LINES * 2 ||
    HIDDEN.test(code) ||
    /coderabbit:/i.test(code) ||
    code.replace(/\s+/g, '') === before.replace(/\s+/g, '') ||
    bracketBalance(code) !== bracketBalance(before)
  ) {
    return null
  }
  return {startLine, endLine, code}
}

/** The fence is longer than any run of backticks, so code cannot end it. */
export function renderFix(fix: Fix): string {
  const runs = fix.code.match(/`+/g) ?? []
  const fence = '`'.repeat(Math.max(3, ...runs.map(run => run.length + 1)))
  return `${fence}suggestion\n${fix.code}\n${fence}`
}

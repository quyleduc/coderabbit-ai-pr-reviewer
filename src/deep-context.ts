/**
 * Collects the code a reviewer would look up first, without spending model
 * turns on it. Every agent turn resends the whole history, so one lookup done
 * here saves far more tokens than it adds to the first prompt.
 *
 * Purely textual heuristics: a miss costs one tool call, never a wrong fact.
 */
// eslint-disable-next-line import/extensions
import {clip, sourceLines, type RepoSnapshot} from './repo-snapshot.ts'

const MAX_BLOCK_LINES = 120
const SMALL_FILE_LINES = 120
const MAX_DEFINITION_LINES = 40
const MAX_CALLERS = 8
const MAX_SYMBOLS = 60
const MAX_PLACES = 400

const CODE =
  /\.(?:c|h|cc|cpp|cxx|hh|hpp|ino|py|pyi|[cm]?[jt]sx?|go|rs|java|kt|cs|swift|rb|php|scala|lua|sh|vue|svelte)$/i
const C_LIKE = /\.(?:c|h|cc|cpp|cxx|hh|hpp|ino)$/i
const JS_LIKE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i
const TEST_PATH = /(?:^|[/_.-])(?:tests?|specs?|__tests__)(?:[/_.-]|$)/i
const KEYWORDS = new Set(
  'if elif else for while switch case return sizeof catch except raise lambda with pass del global do new delete throw typeof await yield assert with not and or in is None True False null true false self this super print len str int float bool list dict set tuple range void char const static struct class def function import from include define string number boolean undefined size_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t printf memcpy memset strlen'.split(
    ' '
  )
)

const family = (path: string): string =>
  C_LIKE.test(path)
    ? 'c'
    : JS_LIKE.test(path)
    ? 'js'
    : path.slice(path.lastIndexOf('.') + 1).replace('pyi', 'py')

/** A leading "*" alone may be a dereference, as in `*out = parse(v);`. */
const COMMENT = /^\s*(?:\/\/|\*(?:[\s/]|$)|\/\*|#\s)/

/** Generated one-line files would make the patterns below very slow. */
const MAX_SEARCH_CHARS = 500
const searchableLines = (text: string): string[] =>
  sourceLines(text).map(line => (line.length > MAX_SEARCH_CHARS ? '' : line))

const indent = (line: string): number =>
  line.length - line.replace(/^[ \t]+/, '').length

/** Lines that sit at the margin without starting or ending a block. */
const isFiller = (line: string): boolean =>
  !line.trim() ||
  /^\s*#\s*(?:if|ifdef|ifndef|else|elif|endif|pragma)\b/.test(line) ||
  /^\w+:\s*$/.test(line)

export interface Range {
  from: number
  to: number
}

/** Last line of the block whose header is at `at` (1-based). */
function blockEnd(lines: readonly string[], at: number): number {
  const base = indent(lines[at - 1])
  let end = at
  for (let i = at + 1; i <= lines.length; i++) {
    const line = lines[i - 1]
    if (isFiller(line)) continue
    if (indent(line) > base) {
      end = i
      continue
    }
    const start = line.trim()
    if (/^[{)\]]/.test(start) && !/^[)\]][;,]?$/.test(start)) {
      end = i
      continue
    }
    return /^(?:[})\]]|end\b)/.test(start) ? i : end
  }
  return end
}

/** Includes a signature split over lines and the comment above it. */
function blockStart(lines: readonly string[], at: number): number {
  let start = at
  while (
    start > 1 &&
    at - start < 8 &&
    lines[start - 2].trim() &&
    !/^\s*[})\]]/.test(lines[start - 2]) &&
    indent(lines[start - 2]) >= indent(lines[at - 1])
  ) {
    start--
  }
  return start
}

/** Headers around a line, innermost first. */
function headersAround(lines: readonly string[], at: number): number[] {
  const headers: number[] = []
  let depth = isFiller(lines[at - 1] ?? '') ? Infinity : indent(lines[at - 1])
  for (let i = at - 1; i >= 1 && depth > 0; i--) {
    const line = lines[i - 1]
    if (isFiller(line) || indent(line) >= depth) continue
    if (/^\s*[})\]]/.test(line) && !/[{(:]\s*$/.test(line)) continue
    depth = indent(line)
    if (/^\s*\{\s*$/.test(line)) {
      // The signature is above a brace on its own line, maybe split in two.
      let head = i - 1
      while (head > 1 && indent(lines[head - 1]) > depth) head--
      const above = lines[head - 1] ?? ''
      if (above.trim() && !/[;{}:]\s*$/.test(above)) i = head
    }
    headers.push(i)
  }
  return headers
}

/** The largest enclosing block that is still small enough to show whole. */
export function enclosingBlock(lines: readonly string[], at: number): Range {
  let best: Range | undefined
  for (const header of [at, ...headersAround(lines, at)]) {
    if (header > lines.length) continue
    const range = {
      from: blockStart(lines, header),
      to: blockEnd(lines, header)
    }
    if (range.to - range.from >= MAX_BLOCK_LINES) break
    best = {
      from: Math.min(best?.from ?? at, range.from),
      to: Math.max(best?.to ?? at, range.to)
    }
  }
  return best ?? {from: Math.max(1, at - 3), to: Math.min(lines.length, at + 3)}
}

export interface PatchLines {
  added: Set<number>
  /** Removed text, keyed by the new-file line it used to precede. */
  removed: Map<number, string[]>
  hunks: Range[]
}

export function parsePatch(patch: string): PatchLines {
  const result: PatchLines = {added: new Set(), removed: new Map(), hunks: []}
  let line = 0
  for (const raw of patch.split('\n')) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(raw)
    if (header) {
      const size = header[2] === undefined ? 1 : Number(header[2])
      // A pure deletion reports the line before it.
      line = Number(header[1]) + (size === 0 ? 1 : 0)
      result.hunks.push({from: line, to: line + Math.max(size, 1) - 1})
    } else if (result.hunks.length === 0 || raw.startsWith('\\')) {
      continue
    } else if (raw.startsWith('-')) {
      const removed = result.removed.get(line) ?? []
      removed.push(raw.slice(1).replace(/\r$/, ''))
      result.removed.set(line, removed)
    } else if (raw.startsWith('+')) {
      result.added.add(line++)
    } else if (raw.startsWith(' ')) {
      line++
    }
  }
  return result
}

/** Remembers what one session has already seen, so nothing is sent twice. */
export class ShownCode {
  private readonly shown = new Map<string, Set<number>>()

  hasFile(path: string): boolean {
    return this.shown.has(path)
  }

  has(path: string, line: number): boolean {
    return this.shown.get(path)?.has(line) ?? false
  }

  add(path: string, range: Range): void {
    const lines = this.shown.get(path) ?? new Set<number>()
    for (let line = range.from; line <= range.to; line++) lines.add(line)
    this.shown.set(path, lines)
  }

  /** Splits a range into the parts this session has not seen yet. */
  unseen(path: string, range: Range): Range[] {
    const parts: Range[] = []
    for (let line = range.from; line <= range.to; line++) {
      if (this.has(path, line)) continue
      const last = parts[parts.length - 1]
      if (last?.to === line - 1) last.to = line
      else parts.push({from: line, to: line})
    }
    return parts
  }
}

function mergeRanges(ranges: readonly Range[]): Range[] {
  const merged: Range[] = []
  for (const range of [...ranges].sort((a, b) => a.from - b.from)) {
    const last = merged[merged.length - 1]
    if (last && range.from <= last.to + 3) last.to = Math.max(last.to, range.to)
    else merged.push({...range})
  }
  return merged
}

function renderChanged(
  lines: readonly string[],
  patch: PatchLines,
  ranges: readonly Range[]
): string {
  const rows: string[] = []
  const removedAt = (line: number): void => {
    for (const text of patch.removed.get(line) ?? []) {
      rows.push(`-     ${clip(text)}`)
    }
  }
  for (const range of ranges) {
    if (range.from > 1 || rows.length > 0) rows.push('...')
    for (let line = range.from; line <= range.to; line++) {
      removedAt(line)
      rows.push(
        `${patch.added.has(line) ? '+' : ' '}${line}: ${clip(lines[line - 1])}`
      )
    }
    if (range.to === lines.length) removedAt(lines.length + 1)
  }
  return rows.join('\n')
}

/**
 * Diff and surrounding code as one numbered listing. Falls back to the plain
 * patch when the snapshot cannot be matched with it.
 */
export function renderChangedFile(
  file: {path: string; patch: string},
  repo: RepoSnapshot,
  shown: ShownCode,
  spare: number
): string {
  const content = repo.files.get(file.path)
  const patch = parsePatch(file.patch)
  if (content === undefined || patch.hunks.length === 0) return file.patch
  const lines = sourceLines(content)
  if ([...patch.added].some(line => line > lines.length)) return file.patch
  const clamp = (range: Range): Range => ({
    from: Math.max(1, Math.min(range.from, lines.length)),
    to: Math.min(range.to, lines.length)
  })
  const hunks = mergeRanges(patch.hunks.map(clamp))
  const narrow = renderChanged(lines, patch, hunks)
  let ranges = hunks
  let text = narrow
  if (CODE.test(file.path) && !TEST_PATH.test(file.path)) {
    const changed = [...patch.added, ...patch.removed.keys()].filter(
      line => line <= lines.length
    )
    const wide =
      lines.length <= SMALL_FILE_LINES
        ? [{from: 1, to: lines.length}]
        : mergeRanges([
            ...hunks,
            ...changed.map(line => enclosingBlock(lines, line))
          ])
    const expanded = renderChanged(lines, patch, wide)
    if (expanded.length - narrow.length <= spare) {
      ranges = wide
      text = expanded
    }
  }
  for (const range of ranges) shown.add(file.path, range)
  return text
}

type Kind = 'definition' | 'declaration' | 'use'

function classify(line: string, name: string, language: string): Kind {
  const keyword = new RegExp(
    `(?:^|\\s)(?:def|class|function\\*?|func(?:\\s*\\([^)]*\\))?|fn|interface|type|struct|enum|union|trait|const|let|var|val|#\\s*define)\\s+${name}\\b`
  )
  const trimmed = line.trim()
  if (keyword.test(line)) {
    return /^(?:struct|class|enum|union)\s+\w+;$/.test(trimmed)
      ? 'declaration'
      : 'definition'
  }
  if (new RegExp(`^\\}\\s*${name}\\s*;`).test(trimmed)) return 'definition'
  if (
    /^(?:return|else|if|while|for|switch|case|throw|await|new)\b/.test(trimmed)
  )
    return 'use'
  // Type and name with a parameter list, as in C, Java or C#.
  if (
    /^(?:c|java|cs|kt|swift|php|scala)$/.test(language) &&
    new RegExp(
      `^\\s*[A-Za-z_][\\w:<>*&~\\s,]*[\\s*&:]${name}\\s*\\([^=]*$`
    ).test(line) &&
    /^[A-Za-z_~]/.test(trimmed) &&
    indent(line) <= 4
  ) {
    return trimmed.endsWith(';') ? 'declaration' : 'definition'
  }
  // A class method whose signature may continue on the next line.
  if (
    language === 'js' &&
    new RegExp(
      `^(?:(?:public|private|protected|static|override|async|get|set)\\s+)+\\*?${name}\\s*(?:<[^(]*>)?\\(`
    ).test(trimmed)
  ) {
    return 'definition'
  }
  // Method shorthand.
  return language === 'js' &&
    !KEYWORDS.has(name) &&
    new RegExp(`^${name}\\s*\\([^)]*\\)\\s*(?::[^=]*)?\\{$`).test(trimmed)
    ? 'definition'
    : 'use'
}

interface Place {
  path: string
  line: number
  kind: Kind
}

/** One pass over the repository for all requested names. */
function locate(
  repo: RepoSnapshot,
  names: ReadonlySet<string>,
  families?: ReadonlySet<string>
): Map<string, Place[]> {
  const found = new Map<string, Place[]>()
  if (names.size === 0) return found
  for (const [path, text] of repo.files) {
    if (!CODE.test(path) || (families && !families.has(family(path)))) continue
    let present = false
    for (const name of names) {
      if (text.includes(name)) {
        present = true
        break
      }
    }
    if (!present) continue
    for (const [index, line] of sourceLines(text).entries()) {
      if (line.length > MAX_SEARCH_CHARS || COMMENT.test(line)) continue
      const seen = new Set<string>()
      for (const match of line.matchAll(/[A-Za-z_]\w*/g)) {
        const name = match[0]
        if (!names.has(name) || seen.has(name)) continue
        seen.add(name)
        const places = found.get(name) ?? []
        if (places.length < MAX_PLACES) {
          places.push({
            path,
            line: index + 1,
            kind: classify(line, name, family(path))
          })
        }
        found.set(name, places)
      }
    }
  }
  return found
}

/** Name introduced by a header line, if it looks like one. */
function definedName(line: string, language: string): string | undefined {
  if (line.length > MAX_SEARCH_CHARS) return undefined
  for (const match of line.matchAll(/[A-Za-z_]\w{2,}/g)) {
    if (
      !KEYWORDS.has(match[0]) &&
      classify(line, match[0], language) === 'definition'
    ) {
      return match[0]
    }
  }
  return undefined
}

function usedNames(line: string): string[] {
  const names: string[] = []
  const code = line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""')
  if (line.length > MAX_SEARCH_CHARS || COMMENT.test(code)) return names
  for (const match of code.matchAll(/([A-Za-z_]\w{2,})(\s*\()?/g)) {
    const [, name, call] = match
    if (KEYWORDS.has(name)) continue
    if (call || /^[A-Z]/.test(name)) names.push(name)
  }
  return names
}

function numbered(lines: readonly string[], range: Range): string {
  const rows: string[] = []
  for (let line = range.from; line <= range.to; line++) {
    rows.push(` ${line}: ${clip(lines[line - 1])}`)
  }
  return rows.join('\n')
}

function definitionRange(lines: readonly string[], at: number): Range {
  let head = at
  if (/^\s*\}/.test(lines[at - 1])) {
    // typedef struct {...} name;
    while (head > 1 && (head === at || indent(lines[head - 1]) > 0)) head--
  }
  const from = blockStart(lines, head)
  const to = head === at ? blockEnd(lines, at) : at
  return {from, to: Math.min(to, from + MAX_DEFINITION_LINES - 1)}
}

/**
 * Names such as "read" or "run" exist in many modules. Outside C, where
 * linking is global, a real user has to mention the defining module.
 */
function canReach(
  repo: RepoSnapshot,
  user: string,
  modules: ReadonlySet<string>
): boolean {
  const content = repo.files.get(user) ?? ''
  for (const path of modules) {
    if (path === user || /^(?:c|java|cs|kt|go|swift)$/.test(family(path))) {
      return true
    }
    const file = path.slice(path.lastIndexOf('/') + 1).replace(/\.\w+$/, '')
    const stem = /^(?:index|__init__|mod)$/.test(file)
      ? path.split('/').slice(-2, -1)[0] ?? file
      : file
    if (new RegExp(`\\b${stem.replace(/\W/g, '\\$&')}\\b`).test(content))
      return true
  }
  return false
}

/** Definitions the given lines rely on, and callers of what they change. */
export function relatedCode(
  repo: RepoSnapshot,
  focus: ReadonlyArray<{path: string; lines: readonly number[]}>,
  shown: ShownCode,
  budget: number,
  /** Files shown elsewhere in the prompt. */
  skip: ReadonlySet<string> = new Set()
): string {
  /** Name -> language families that use it. */
  const used = new Map<string, Set<string>>()
  /** Changed symbol -> modules that define it. */
  const changed = new Map<string, Set<string>>()
  const families = new Set<string>()
  const ordered = [...focus].sort(
    (a, b) => Number(TEST_PATH.test(a.path)) - Number(TEST_PATH.test(b.path))
  )
  for (const {path, lines: at} of ordered) {
    const content = repo.files.get(path)
    if (content === undefined || !CODE.test(path)) continue
    families.add(family(path))
    const lines = sourceLines(content)
    for (const line of at) {
      if (line < 1 || line > lines.length) continue
      for (const name of usedNames(lines[line - 1])) {
        used.set(name, (used.get(name) ?? new Set()).add(family(path)))
      }
      if (TEST_PATH.test(path)) continue
      for (const header of [line, ...headersAround(lines, line)]) {
        const name = definedName(lines[header - 1], family(path))
        if (!name || name === 'main' || name.startsWith('__')) continue
        const known = changed.get(name)
        if (known) known.add(path)
        else if (changed.size < MAX_SYMBOLS) changed.set(name, new Set([path]))
      }
    }
  }
  const wanted = [...used.keys()].slice(0, MAX_SYMBOLS * 4)
  const places = locate(repo, new Set([...changed.keys(), ...wanted]), families)
  const parts: string[] = []
  let left = budget
  const push = (path: string, range: Range, label: string): boolean => {
    if (skip.has(path)) return true
    const lines = sourceLines(repo.files.get(path) ?? '')
    const text = shown
      .unseen(path, {
        from: Math.max(1, range.from),
        to: Math.min(range.to, lines.length)
      })
      .map(part => numbered(lines, part))
      .join('\n ...\n')
    if (!text) return true
    const block = `### ${path} (${label})\n${text}`
    if (block.length > left) return false
    left -= block.length
    parts.push(block)
    shown.add(path, range)
    return true
  }

  // Callers first: a broken caller is what a diff-only review misses.
  for (const [name, modules] of changed) {
    const callers = (places.get(name) ?? [])
      .filter(
        place =>
          place.kind === 'use' &&
          !shown.has(place.path, place.line) &&
          canReach(repo, place.path, modules)
      )
      .sort(
        (a, b) =>
          Number(TEST_PATH.test(a.path)) - Number(TEST_PATH.test(b.path))
      )
    // A name used everywhere is a common word, not a contract to check.
    if (callers.length > 20) continue
    for (const place of callers.slice(0, MAX_CALLERS)) {
      if (left < budget / 2) break
      if (shown.has(place.path, place.line)) continue
      push(
        place.path,
        {from: place.line - 3, to: place.line + 3},
        `uses ${name}`
      )
    }
    if (callers.length > MAX_CALLERS) {
      parts.push(
        `[${name}: ${callers.length - MAX_CALLERS} more uses, see find_symbol]`
      )
    }
  }
  for (const name of wanted) {
    const defined = (places.get(name) ?? []).filter(
      place => place.kind !== 'use' && used.get(name)?.has(family(place.path))
    )
    if (defined.length === 0 || defined.length > 4) continue
    for (const place of defined) {
      push(
        place.path,
        definitionRange(
          sourceLines(repo.files.get(place.path) ?? ''),
          place.line
        ),
        `${place.kind} of ${name}`
      )
    }
  }
  return parts.join('\n\n')
}

/** Definition and uses of a symbol in one answer, instead of grep and reads. */
export function findSymbol(
  repo: RepoSnapshot,
  name: string,
  shown: ShownCode
): string {
  if (!/^[A-Za-z_]\w*$/.test(name)) {
    throw new Error('name must be one identifier; use grep for other text')
  }
  const places = locate(repo, new Set([name])).get(name) ?? []
  if (places.length === 0) return `No code uses ${name}; try grep.`
  const out: string[] = []
  const defined = places.filter(place => place.kind !== 'use')
  for (const place of defined.slice(0, 4)) {
    const lines = sourceLines(repo.files.get(place.path) ?? '')
    const range = definitionRange(lines, place.line)
    const parts = shown.unseen(place.path, range)
    out.push(
      `${place.kind} at ${place.path}:${place.line}${
        parts.length === 0 ? ' (already shown above)' : ''
      }`
    )
    for (const part of parts) out.push(numbered(lines, part))
    shown.add(place.path, range)
  }
  if (defined.length > 4) out.push(`[${defined.length - 4} more definitions]`)
  const uses = places.filter(place => place.kind === 'use')
  out.push(`${uses.length} uses:`)
  for (const place of uses.slice(0, 30)) {
    const line = sourceLines(repo.files.get(place.path) ?? '')[place.line - 1]
    out.push(`${place.path}:${place.line}: ${clip(line.trim())}`)
  }
  if (uses.length > 30) out.push(`[${uses.length - 30} more uses]`)
  return out.join('\n')
}

/** Source whose behavior matters at run time, unlike tests and documents. */
export const isRuntimeCode = (path: string): boolean =>
  CODE.test(path) && !TEST_PATH.test(path)

const ENTRY_POINT =
  /^(?:main|setup|loop|app_main|handler|default|test_\w+|__\w+__|\w*(?:ISR|_Handler|_IRQHandler))$/

/**
 * False only when the function around a line is plainly unused outside tests.
 * Undefined when a text search cannot tell, such as for framework hooks.
 */
export function hasCaller(
  repo: RepoSnapshot,
  path: string,
  at: number
): boolean | undefined {
  const content = repo.files.get(path)
  if (content === undefined || !isRuntimeCode(path)) return undefined
  const lines = sourceLines(content)
  for (const header of [at, ...headersAround(lines, at)]) {
    const text = lines[header - 1] ?? ''
    const name = definedName(text, family(path))
    if (!name || !new RegExp(`\\b${name}\\s*\\(`).test(text)) continue
    if (
      ENTRY_POINT.test(name) ||
      /\b(?:export|override|virtual|public|extern)\b/.test(text) ||
      /^\s*(?:@|#\[|\[)/.test(lines[header - 2] ?? '')
    ) {
      return undefined
    }
    return (locate(repo, new Set([name])).get(name) ?? []).some(
      place => place.kind === 'use' && !TEST_PATH.test(place.path)
    )
  }
  return undefined
}

const MAX_CLAIM_FUNCTIONS = 8
const MAX_CLAIM_USES = 8
const MAX_CLAIM_PAIRS = 10

const definesFunction = (line: string, name: string): boolean =>
  new RegExp(
    `\\b${name}\\s*(?:<[^(]*>)?\\(|\\b${name}\\b[^=]*=\\s*(?:async\\b|function\\b|\\(|\\w+\\s*=>)`
  ).test(line)

/** The innermost function around a line, also when its signature is split. */
function functionAround(
  lines: readonly string[],
  at: number,
  language: string
): string | undefined {
  for (const header of headersAround(lines, at)) {
    let head = header
    if (/^\s*\)/.test(lines[head - 1])) {
      const depth = indent(lines[head - 1])
      do head--
      while (
        head > 1 &&
        !(indent(lines[head - 1]) <= depth && lines[head - 1].trim())
      )
    }
    const line = lines[head - 1] ?? ''
    const name = definedName(line, language)
    if (name && definesFunction(line, name)) return name
  }
  return undefined
}

/**
 * Where the functions named in findings are really used. Models state calls
 * that do not exist, and a text search settles that without a model turn.
 */
export function callFacts(
  repo: RepoSnapshot,
  findings: readonly string[]
): string {
  const named = findings.map(
    text =>
      new Set(
        // Plain words are no function names; "retry" or "file" would mislead.
        (text.match(/[A-Za-z_]\w{3,}/g) ?? []).filter(
          name => /[a-z\d][A-Z]|\w_\w/.test(name) && !KEYWORDS.has(name)
        )
      )
  )
  const files = new Map<string, string[]>()
  const linesOf = (path: string): string[] => {
    const lines = files.get(path) ?? sourceLines(repo.files.get(path) ?? '')
    files.set(path, lines)
    return lines
  }
  const facts = new Map<
    string,
    {path: string; body: Range; uses: Place[]; rows: string[]}
  >()
  const all = new Set(named.flatMap(names => [...names]))
  for (const [name, places] of locate(repo, all)) {
    if (facts.size >= MAX_CLAIM_FUNCTIONS) break
    const runtime = places.filter(place => isRuntimeCode(place.path))
    const textAt = (place: Place): string => linesOf(place.path)[place.line - 1]
    const defined = runtime.filter(place => place.kind === 'definition')
    // Several things of one name cannot be told apart by text.
    if (
      defined.length !== 1 ||
      !definesFunction(textAt(defined[0]), name) ||
      places.length >= MAX_PLACES ||
      runtime.some(
        place =>
          place.kind === 'use' &&
          new RegExp(`\\b${name}\\??\\s*(?::|=(?!=))`).test(textAt(place))
      )
    ) {
      continue
    }
    const {path, line} = defined[0]
    const uses = runtime.filter(place => {
      if (place.kind !== 'use') return false
      const lines = linesOf(place.path)
      const top = headersAround(lines, place.line).pop() ?? place.line
      return !/^\s*(?:import\b|from\b|#\s*include\b|export\s*(?:type\s*)?\{)/.test(
        lines[top - 1]
      )
    })
    facts.set(name, {
      path,
      body: {from: line, to: blockEnd(linesOf(path), line)},
      uses,
      rows: uses.slice(0, MAX_CLAIM_USES).map(place => {
        const user = functionAround(
          linesOf(place.path),
          place.line,
          family(place.path)
        )
        return `- ${place.path}:${place.line}${
          user ? ` in ${user}` : ''
        }: ${clip(textAt(place).trim())}`
      })
    })
  }
  const mentions = (user: string, name: string): boolean => {
    const {path, body} = facts.get(user)!
    return facts
      .get(name)!
      .uses.some(
        use => use.path === path && use.line >= body.from && use.line <= body.to
      )
  }
  const apart = new Set<string>()
  for (const names of named) {
    const known = [...facts.keys()].filter(name => names.has(name))
    for (const [index, a] of known.entries()) {
      for (const b of known.slice(index + 1)) {
        if (!mentions(a, b) && !mentions(b, a)) apart.add(`${a} / ${b}`)
      }
    }
  }
  const parts = [...facts].map(([name, {path, body, uses, rows}]) =>
    [
      `${name} (${path}:${body.from}) ${
        uses.length > 0 ? 'is used at:' : 'is not used outside tests.'
      }`,
      ...rows,
      ...(uses.length > rows.length
        ? [`[${uses.length - rows.length} more, see find_symbol]`]
        : [])
    ].join('\n')
  )
  if (apart.size > 0) {
    parts.push(
      `Neither function mentions the other: ${[...apart]
        .slice(0, MAX_CLAIM_PAIRS)
        .join('; ')}`
    )
  }
  return parts.join('\n')
}

/** Names too common to say anything about error handling. */
const HARMLESS = new Set(
  'get set has add append push pop join split strip format log debug info warning error isinstance getattr hasattr min max abs round sorted range enumerate zip map filter keys values items update extend copy replace lower upper startswith endswith String Number Boolean Array Object now time'.split(
    ' '
  )
)

function calledNames(line: string): string[] {
  const code = line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""')
  if (
    /^\s*(?:\/\/|#|\*(?:[\s/]|$)|(?:async\s+)?def\s|function\s|class\s)/.test(
      code
    )
  ) {
    return []
  }
  return [...code.matchAll(/([A-Za-z_]\w*)\s*\(/g)]
    .map(match => match[1])
    .filter(name => !KEYWORDS.has(name) && !HARMLESS.has(name))
}

interface Handled {
  name: string
  from: number
  to: number
  hasTry: boolean
  /** Calls by line, split by whether a try block covers them. */
  guarded: Map<number, string[]>
  bare: Map<number, string[]>
}

/** Splits every function of a file into guarded and unguarded calls. */
function errorHandling(path: string, lines: readonly string[]): Handled[] {
  const functions: Handled[] = []
  for (let head = 1; head <= lines.length; head++) {
    const name = definedName(lines[head - 1], family(path))
    if (!name || /^\s*(?:export\s+)?class\b/.test(lines[head - 1])) continue
    const item: Handled = {
      name,
      from: head,
      to: blockEnd(lines, head),
      hasTry: false,
      guarded: new Map(),
      bare: new Map()
    }
    // Indentation of the try statement and which of its blocks we are in.
    let depth = -1
    let inTry = false
    for (let at = head + 1; at <= item.to; at++) {
      const line = lines[at - 1]
      if (isFiller(line)) continue
      const level = indent(line)
      if (/^\s*try\b\s*[:{]?\s*$/.test(line)) {
        item.hasTry = true
        if (depth < 0 || level <= depth) {
          depth = level
          inTry = true
        }
        continue
      }
      if (/^\s*\}?\s*(?:except|catch|finally|else)\b/.test(line)) {
        if (level === depth) inTry = false
        if (level <= depth) continue
      } else if (depth >= 0 && level <= depth) {
        depth = -1
        inTry = false
      }
      const names = calledNames(line)
      if (names.length === 0) continue
      if (inTry) item.guarded.set(at, names)
      else if (depth < 0) item.bare.set(at, names)
    }
    functions.push(item)
  }
  return functions
}

/**
 * The same operation is protected in one place and bare in another, directly
 * or through helpers of the same file. Inconsistent handling is a classic
 * sign of a forgotten case, and finding it needs no model.
 */
export function inconsistentHandling(
  repo: RepoSnapshot,
  shown: ShownCode,
  limit = 10
): string[] {
  const found: string[] = []
  for (const [path, content] of repo.files) {
    if (!isRuntimeCode(path) || !shown.hasFile(path)) continue
    const lines = searchableLines(content)
    const functions = errorHandling(path, lines)
    const local = new Map(functions.map(item => [item.name, item]))
    const guarded = new Map<string, number>()
    for (const item of functions) {
      for (const [at, names] of item.guarded) {
        for (const name of names) if (!guarded.has(name)) guarded.set(name, at)
      }
    }
    /** Path of helper names to an operation that is guarded elsewhere. */
    const reach = (name: string, seen: Set<string>): string[] | undefined => {
      if (seen.has(name) || seen.size > 6) return undefined
      seen.add(name)
      if (guarded.has(name)) return [name]
      const helper = local.get(name)
      if (!helper) return undefined
      for (const names of helper.bare.values()) {
        for (const next of names) {
          const rest = reach(next, seen)
          if (rest) return [name, ...rest]
        }
      }
      return undefined
    }
    for (const item of functions.filter(entry => entry.hasTry)) {
      for (const [at, names] of item.bare) {
        if (!shown.has(path, at)) continue
        for (const name of names) {
          const chain = reach(name, new Set([item.name]))
          const last = chain?.[chain.length - 1]
          if (!chain || last === undefined) continue
          found.push(
            `${path}:${at}: ${clip(lines[at - 1].trim())}  [${chain.join(
              ' -> '
            )} is bare here, but ${last} is inside try at line ${guarded.get(
              last
            )}]`
          )
          break
        }
        if (found.length >= limit) return found
      }
    }
  }
  return found
}

const BOOLEAN_FUNCTION = [
  /\bbool\s+(?:\w+::)*(\w+)\s*\([^;]*\{/,
  /\bdef\s+(\w+)\s*\(.*->\s*bool\s*:/,
  /(?:\bfunction\s+|^\s*(?:(?:async|public|private|static|export)\s+)*)(\w+)\s*\(.*\)\s*:\s*boolean\s*\{/
]

/** Whether some call of `name` on this line is a statement of its own. */
function dropsResult(line: string, name: string): boolean {
  if (/^\s*(?:\/\/|#|\*(?:[\s/]|$))/.test(line)) return false
  for (const match of line.matchAll(new RegExp(`\\b${name}\\s*\\(`, 'g'))) {
    const at = match.index ?? 0
    const before = line.slice(0, at).replace(/(?:[\w\])]+(?:\.|->|::))+$/, '')
    if (!/(?:^|[;{}])\s*$/.test(before)) continue
    let depth = 0
    for (let end = at + match[0].length - 1; end < line.length; end++) {
      if (line[end] === '(') depth++
      else if (line[end] === ')' && --depth === 0) {
        if (/^\s*(?:;|$)/.test(line.slice(end + 1))) return true
        break
      }
    }
  }
  return false
}

/**
 * Functions that report failure by returning false, and calls that drop that
 * answer. Harmless when the failing input is impossible, which is the question
 * the reviewer gets; easy to overlook otherwise, as nothing visibly fails.
 */
export function ignoredFailures(
  repo: RepoSnapshot,
  shown: ShownCode,
  limit = 6
): string[] {
  const failing = new Map<string, string | null>()
  for (const [path, content] of repo.files) {
    if (!isRuntimeCode(path)) continue
    const lines = searchableLines(content)
    for (const [index, line] of lines.entries()) {
      const name = BOOLEAN_FUNCTION.map(rule => rule.exec(line)?.[1]).find(
        Boolean
      )
      if (!name) continue
      const end = blockEnd(lines, index + 1)
      const at = lines.findIndex(
        (body, row) =>
          row >= index && row < end && /\breturn\s+(?:false|False)\b/.test(body)
      )
      if (at < 0) continue
      // Two functions of one name cannot be told apart by text.
      failing.set(
        name,
        failing.has(name)
          ? null
          : `${path}:${at + 1}: ${clip(lines[at].trim())}`
      )
    }
  }
  const found: string[] = []
  for (const [name, failure] of failing) {
    if (failure === null) continue
    const calls: string[] = []
    for (const [path, content] of repo.files) {
      if (!isRuntimeCode(path) || !shown.hasFile(path)) continue
      for (const [index, line] of searchableLines(content).entries()) {
        if (shown.has(path, index + 1) && dropsResult(line, name)) {
          calls.push(`  ${path}:${index + 1}: ${clip(line.trim())}`)
        }
      }
    }
    if (calls.length === 0) continue
    found.push(
      `${name}() fails at ${failure}\n${calls.slice(0, 10).join('\n')}`
    )
    if (found.length >= limit) break
  }
  return found
}

const FAILURE_STATE =
  /unavail|denied|permission|error|fail|offline|disconnect|timeout|invalid|unknown|no_?data|stale|expired|missing/i

/** Enumerations with a failure-like member, by type name. */
function failureStates(repo: RepoSnapshot): Map<string, string[]> {
  const states = new Map<string, string[]>()
  for (const [path, content] of repo.files) {
    if (!isRuntimeCode(path)) continue
    const lines = searchableLines(content)
    for (const [index, line] of lines.entries()) {
      const name =
        /^\s*(?:(?:export|public|typedef|const)\s+)*(?:enum\s+(?:class\s+|struct\s+)?(\w+)|class\s+(\w+)\s*\(.*\bEnum\b)/.exec(
          line
        )
      const type = name?.[1] ?? name?.[2]
      if (!type) continue
      const body = lines
        .slice(index, blockEnd(lines, index + 1))
        .map(row => row.replace(/\/\/.*|#.*|\/\*.*?\*\//g, ''))
        .join('\n')
      const members = name?.[2]
        ? [...body.matchAll(/^\s+([A-Za-z_]\w*)\s*=/gm)].map(item => item[1])
        : (body.split('{')[1] ?? '')
            .split('}')[0]
            .split(',')
            .map(item => /^\s*(\w+)/.exec(item)?.[1] ?? '')
            .filter(Boolean)
      if (
        members.length < 3 ||
        !members.some(item => FAILURE_STATE.test(item))
      ) {
        continue
      }
      // Two languages may declare the same states; one listing is enough.
      if (!states.has(type)) states.set(type, members)
    }
  }
  return states
}

/**
 * Tests for the good state of a source in code that never tells the bad states
 * apart. A failure then easily looks like a truthful "nothing there" or zero.
 */
export function unhandledStates(
  repo: RepoSnapshot,
  shown: ShownCode,
  limit = 8
): string[] {
  const found: string[] = []
  for (const [type, members] of failureStates(repo)) {
    const calls: string[] = []
    const member = new RegExp(`\\b${type}(?:::|\\.)(\\w+)`, 'g')
    const test = new RegExp(
      `([\\w.>\\[\\]-]*\\w\\]?)\\s*(?:===?|!==?|is(?:\\s+not)?)\\s*(?:\\w+(?:::|\\.))*${type}(?:::|\\.)(\\w+)`,
      'g'
    )
    for (const [path, content] of repo.files) {
      if (!isRuntimeCode(path) || !shown.hasFile(path)) continue
      if (!content.includes(type)) continue
      const lines = searchableLines(content)
      for (const [index, line] of lines.entries()) {
        if (!shown.has(path, index + 1)) continue
        if (/^\s*(?:\/\/|#|\*(?:[\s/]|$))/.test(line)) continue
        const subjects = [...line.matchAll(test)]
          .filter(match => !FAILURE_STATE.test(match[2]))
          .map(match => match[1])
        if (subjects.length === 0) continue
        const block = enclosingBlock(lines, index + 1)
        const body = lines.slice(block.from - 1, block.to).join('\n')
        const handled =
          [...body.matchAll(member)].some(match =>
            FAILURE_STATE.test(match[1])
          ) ||
          // Handed to a helper, which may tell the states apart.
          subjects.every(subject =>
            [
              `(${subject},`,
              `(${subject})`,
              `, ${subject},`,
              `, ${subject})`
            ].some(text => body.includes(text))
          )
        if (!handled) {
          calls.push(`  ${path}:${index + 1}: ${clip(line.trim())}`)
        }
      }
    }
    if (calls.length === 0) continue
    found.push(
      `${type} {${members.join(', ')}}\n${calls.slice(0, limit).join('\n')}`
    )
    if (found.length >= 3) break
  }
  return found
}

/**
 * Where the fields used by some code are filled in, followed for two steps.
 * Checks usually sit at the entrance, far from the code that relies on them.
 */
export function fieldOrigins(
  repo: RepoSnapshot,
  cited: readonly {path: string; line: number}[],
  limit = 12
): {path: string; line: number; text: string}[] {
  const fieldsOf = (text: string): string[] =>
    [...text.matchAll(/(?:\.|->)([A-Za-z_]\w{3,})\b(?!\s*\()/g)].map(
      match => match[1]
    )
  const near: string[] = []
  const around: string[] = []
  for (const at of cited) {
    const lines = searchableLines(repo.files.get(at.path) ?? '')
    if (at.line < 1 || at.line > lines.length) continue
    const block = enclosingBlock(lines, at.line)
    near.push(...fieldsOf(lines[at.line - 1]))
    around.push(...fieldsOf(lines.slice(block.from - 1, block.to).join('\n')))
  }
  const seen = new Set<string>()
  const skip = new Set(cited.map(at => `${at.path}:${at.line}`))
  const found: {path: string; line: number; text: string}[] = []
  let names = [...new Set([...near, ...around])].slice(0, 6)
  for (let step = 0; step < 2 && names.length > 0; step++) {
    const next: string[] = []
    for (const name of names) {
      seen.add(name)
      const write = new RegExp(
        `(?:["']${name}["']|(?:\\.|->)${name}(?:\\[[^\\]]*\\])?\\s*=(?!=)|\\w\\s*\\((?:.*[^\\w])?${name}\\s*,)`
      )
      let count = 0
      for (const [path, content] of repo.files) {
        if (!isRuntimeCode(path) || !content.includes(name)) continue
        for (const [index, line] of searchableLines(content).entries()) {
          if (count >= 3 || found.length >= limit) break
          const key = `${path}:${index + 1}`
          if (skip.has(key) || !write.test(line)) continue
          skip.add(key)
          count++
          found.push({path, line: index + 1, text: clip(line.trim())})
          next.push(...fieldsOf(line))
        }
      }
    }
    names = [...new Set(next)].filter(name => !seen.has(name)).slice(0, 6)
  }
  return found
}

/** Lines a PR adds, by path. */
export type AddedLinesByPath = ReadonlyMap<string, ReadonlySet<number>>

const TABLE =
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(:[^=]*(?:=>[^=]*)*)?=\s*\{/
const TYPESCRIPT = /\.[cm]?tsx?$/i

/**
 * Object literals used as tables and read with a computed key. A key such as
 * "constructor" finds what every JavaScript object inherits, not "missing".
 */
export function inheritedLookups(
  repo: RepoSnapshot,
  added: AddedLinesByPath,
  limit = 6
): string[] {
  const found: string[] = []
  for (const [path, numbers] of added) {
    const content = repo.files.get(path)
    if (content === undefined || !JS_LIKE.test(path) || !isRuntimeCode(path)) {
      continue
    }
    const lines = searchableLines(content)
    for (const [index, line] of lines.entries()) {
      const table = TABLE.exec(line)
      if (!table) continue
      const name = table[1].replace(/\$/g, '\\$&')
      // Prettier may put the type on the same line only; other key types are
      // closed sets that the compiler checks.
      if (
        TYPESCRIPT.test(path) &&
        !/Record<\s*string\b|\[\s*\w+\s*:\s*string\s*\]/.test(table[2] ?? '')
      ) {
        continue
      }
      const read = new RegExp(
        `(?<![\\w$.])${name}\\[\\s*(?!['"\`\\d\\]])([^\\]]+)\\](?!\\s*(?:=(?!=)|\\+\\+|--|[-+*/|&?]{1,2}=))|([\\w$.]+)\\s+in\\s+${name}\\b`
      )
      for (const at of numbers) {
        const text = lines[at - 1] ?? ''
        const match = COMMENT.test(text) ? null : read.exec(text)
        if (!match) continue
        const block = enclosingBlock(lines, at)
        const body = lines.slice(block.from - 1, block.to).join('\n')
        const key = (match[1] ?? match[2]).trim().replace(/\W/g, '\\$&')
        const safe =
          new RegExp(`hasOwn(?:Property\\.call)?\\(\\s*${name}\\b`).test(
            body
          ) ||
          // The key comes from the table itself.
          new RegExp(
            `\\b${key}\\b[^\\n]*\\b(?:of|in)\\s+(?:Object\\.\\w+\\(\\s*)?${name}\\b`
          ).test(body.replace(text, text.startsWith('for') ? text : '')) ||
          new RegExp(`Object\\.keys\\(\\s*${name}\\s*\\)`).test(body)
        if (safe) continue
        found.push(
          `${path}:${at}: ${clip(text.trim())}  [${
            table[1]
          } is a plain object, line ${index + 1}]`
        )
        if (found.length >= limit) return found
      }
    }
  }
  return found
}

/** A call that deletes what a pattern matches, keeping at most one group. */
const DELETES =
  /\.replace(?:All)?\((?:[^'"`]|\\['"`])*,\s*(['"`])(?:\$1)?\1\s*\)|\bre\.sub\(\s*r?(['"]).*?\2\s*,\s*r?(['"])(?:\\1)?\3/
const CLEANER = /saniti[sz]e|clean|strip|scrub|redact/i

/**
 * Added functions that delete parts of a text by pattern. They are written
 * with bad input in mind; what they do to good input is easily overlooked.
 */
export function textCleaners(
  repo: RepoSnapshot,
  added: AddedLinesByPath,
  limit = 4
): string[] {
  const found: string[] = []
  for (const [path, numbers] of added) {
    const content = repo.files.get(path)
    if (content === undefined || !isRuntimeCode(path)) continue
    const lines = searchableLines(content)
    for (const [index, line] of lines.entries()) {
      if (!CLEANER.test(line)) continue
      const name = definedName(line, family(path))
      if (!name || !CLEANER.test(name) || !definesFunction(line, name)) continue
      const end = Math.min(blockEnd(lines, index + 1), index + 60)
      const rows: string[] = []
      for (let at = index + 1; at <= end; at++) {
        // A formatter may spread one call over several lines.
        const call = lines
          .slice(at - 1, at + 4)
          .map(row => row.trim())
          .join(' ')
        const starts = /\.replace(?:All)?\(|\bre\.sub\(/.exec(lines[at - 1])
        if (!starts || !numbers.has(at) || COMMENT.test(lines[at - 1])) continue
        const from = call.indexOf(starts[0])
        const match = DELETES.exec(call.slice(from))
        if (match?.index === 0) {
          rows.push(`  ${path}:${at}: ${clip(match[0])}`)
        }
      }
      if (rows.length === 0) continue
      found.push(
        `${name} (${path}:${index + 1})\n${rows.slice(0, 6).join('\n')}`
      )
      if (found.length >= limit) return found
    }
  }
  return found
}

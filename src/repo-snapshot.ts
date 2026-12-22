/**
 * In-memory, read-only view of the repository at one commit. The archive is
 * never written to disk and nothing in it is executed; links are ignored.
 */
import {gunzipSync} from 'node:zlib'

const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024
const MAX_UNPACKED_BYTES = 400 * 1024 * 1024
const MAX_TEXT_BYTES = 150 * 1024 * 1024
const MAX_FILE_BYTES = 1024 * 1024
const BLOCK = 512

const MAX_READ_LINES = 400
const MAX_LINE_CHARS = 500
const MAX_OUTPUT_CHARS = 30000
const MAX_MATCHES = 80
const MAX_LISTED = 300

export interface RepoSnapshot {
  files: ReadonlyMap<string, string>
  /** Binary, oversized or over-budget files the tools cannot show. */
  omitted: ReadonlySet<string>
}

function field(block: Buffer, start: number, length: number): string {
  const raw = block.subarray(start, start + length)
  const end = raw.indexOf(0)
  return raw.subarray(0, end === -1 ? length : end).toString('utf8')
}

function paxPath(data: Buffer): string | undefined {
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset)
    if (space === -1) return undefined
    const size = Number(data.subarray(offset, space).toString('utf8'))
    if (!Number.isSafeInteger(size) || size <= 0) return undefined
    const entry = data.subarray(space + 1, offset + size - 1).toString('utf8')
    if (entry.startsWith('path=')) return entry.slice(5)
    offset += size
  }
  return undefined
}

/**
 * Git calls any file with a NUL byte binary, but source files do contain stray
 * ones. Keep valid UTF-8 with very few NULs and make those bytes visible.
 */
function decodeText(data: Buffer): string | null {
  if (!data.includes(0)) return data.toString('utf8')
  let nuls = 0
  for (const byte of data) if (byte === 0) nuls++
  if (nuls * 1000 > data.length) return null
  try {
    return showNuls(new TextDecoder('utf-8', {fatal: true}).decode(data))
  } catch {
    return null
  }
}

const showNuls = (text: string): string => text.replaceAll('\0', '␀')

/** Parses a GitHub .tar.gz, dropping its single top-level directory. */
export function parseRepoArchive(archive: Uint8Array): RepoSnapshot {
  if (archive.byteLength > MAX_ARCHIVE_BYTES) {
    throw new Error('Repository archive exceeds size limit')
  }
  const tar = gunzipSync(archive, {maxOutputLength: MAX_UNPACKED_BYTES})
  const files = new Map<string, string>()
  const omitted = new Set<string>()
  let kept = 0
  let longPath: string | undefined
  for (let offset = 0; offset + BLOCK <= tar.length; ) {
    const header = tar.subarray(offset, offset + BLOCK)
    if (header[0] === 0) break
    const size = Number.parseInt(field(header, 124, 12).trim() || '0', 8)
    const start = offset + BLOCK
    if (!Number.isSafeInteger(size) || size < 0 || start + size > tar.length) {
      throw new Error('Repository archive is truncated or malformed')
    }
    const data = tar.subarray(start, start + size)
    offset = start + Math.ceil(size / BLOCK) * BLOCK
    const type = String.fromCharCode(header[156])
    if (type === 'g') continue
    if (type === 'x') {
      longPath = paxPath(data) ?? longPath
      continue
    }
    if (type === 'L') {
      longPath = field(data, 0, data.length)
      continue
    }
    const prefix = field(header, 345, 155)
    const name = field(header, 0, 100)
    const full = longPath ?? (prefix ? `${prefix}/${name}` : name)
    longPath = undefined
    if (type !== '0' && type !== '\0') continue
    const path = full.slice(full.indexOf('/') + 1)
    if (!path) continue
    const content =
      size > MAX_FILE_BYTES || kept + size > MAX_TEXT_BYTES
        ? null
        : decodeText(data)
    if (content === null) {
      omitted.add(path)
      continue
    }
    kept += size
    files.set(path, content)
  }
  if (files.size === 0) throw new Error('Repository archive has no text files')
  return {files, omitted}
}

/** Never climbs: ".." would let a model reach other API paths. */
export function normalizeRepoPath(raw: string): string {
  return raw
    .trim()
    .split('/')
    .filter(part => part !== '' && part !== '.' && part !== '..')
    .join('/')
}

export function sourceLines(text: string): string[] {
  const lines = text.split(/\r?\n/)
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

export const clip = (line: string): string =>
  line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line

export function renderLines(text: string, from = 1, to = Infinity): string {
  const lines = sourceLines(text)
  const start = Math.max(1, Math.floor(from))
  const last = Math.min(
    lines.length,
    Math.floor(to),
    start + MAX_READ_LINES - 1
  )
  if (start > lines.length) {
    return `File has only ${lines.length} lines.`
  }
  let out = ''
  let line = start
  for (; line <= last; line++) {
    const next = `${line}: ${clip(lines[line - 1])}\n`
    if (out.length + next.length > MAX_OUTPUT_CHARS) break
    out += next
  }
  return line <= lines.length
    ? `${out}[lines ${start}-${line - 1} of ${
        lines.length
      }; read on from ${line}]`
    : out
}

const inScope = (path: string, prefix: string): boolean =>
  !prefix || path === prefix || path.startsWith(`${prefix}/`)

/** Tells the model what the tools could not see, so silence is not proof. */
function omittedNote(repo: RepoSnapshot, prefix: string): string {
  const paths = [...repo.omitted].filter(path => inScope(path, prefix))
  if (paths.length === 0) return ''
  const more = paths.length > 20 ? `, and ${paths.length - 20} more` : ''
  return `\n[not searchable (binary, too large or unavailable): ${paths
    .slice(0, 20)
    .join(', ')}${more}]`
}

function requireScope(repo: RepoSnapshot, prefix: string): void {
  if (!prefix) return
  for (const path of repo.files.keys()) if (inScope(path, prefix)) return
  for (const path of repo.omitted) if (inScope(path, prefix)) return
  throw new Error('No such file or directory at the PR head.')
}

export function listFiles(repo: RepoSnapshot, rawPrefix: string): string {
  const prefix = normalizeRepoPath(rawPrefix)
  const all = [...repo.files.keys()]
    .filter(path => inScope(path, prefix))
    .sort()
  requireScope(repo, prefix)
  const note = omittedNote(repo, prefix)
  if (all.length <= MAX_LISTED) return `${all.join('\n')}${note}`
  // Too many files: collapse to the next directory level.
  const skip = prefix ? prefix.length + 1 : 0
  const groups = new Map<string, number>()
  for (const path of all) {
    const slash = path.indexOf('/', skip)
    const key = slash === -1 ? path : `${path.slice(0, slash)}/`
    groups.set(key, (groups.get(key) ?? 0) + 1)
  }
  const rows = [...groups].map(([key, n]) =>
    key.endsWith('/') ? `${key} (${n} files)` : key
  )
  return rows.length <= MAX_LISTED
    ? `${rows.join('\n')}${note}`
    : `${rows.slice(0, MAX_LISTED).join('\n')}\n[${
        rows.length - MAX_LISTED
      } more entries]${note}`
}

/**
 * Literal search only. Model- or PR-influenced regular expressions could
 * backtrack forever, and JavaScript cannot interrupt them.
 */
export function grep(
  repo: RepoSnapshot,
  query: string,
  rawPrefix = '',
  wholeWord = false
): string {
  const prefix = normalizeRepoPath(rawPrefix)
  requireScope(repo, prefix)
  const note = omittedNote(repo, prefix)
  const isWord = (char: string | undefined): boolean =>
    char !== undefined && /\w/.test(char)
  const matches = (line: string): boolean => {
    let at = line.indexOf(query)
    while (at !== -1) {
      if (
        !wholeWord ||
        (!(isWord(query[0]) && isWord(line[at - 1])) &&
          !(isWord(query[query.length - 1]) && isWord(line[at + query.length])))
      ) {
        return true
      }
      at = line.indexOf(query, at + 1)
    }
    return false
  }
  const rows: string[] = []
  let total = 0
  let chars = 0
  for (const [path, text] of repo.files) {
    if (!inScope(path, prefix)) continue
    if (!text.includes(query)) continue
    for (const [index, line] of sourceLines(text).entries()) {
      if (!matches(line)) continue
      total++
      const row = `${path}:${index + 1}: ${clip(line.trim())}`
      if (rows.length < MAX_MATCHES && chars + row.length < MAX_OUTPUT_CHARS) {
        rows.push(row)
        chars += row.length + 1
      }
    }
  }
  if (total === 0) return `No matches.${note}`
  return rows.length < total
    ? `${rows.join('\n')}\n[showing ${
        rows.length
      } of ${total} matches; narrow with path]${note}`
    : `${rows.join('\n')}${note}`
}

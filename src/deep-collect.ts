/**
 * Gathers everything the deep reviewer may read. GitHub access is injected so
 * the Action and the dry-run script share the same coverage rules.
 */
// eslint-disable-next-line import/extensions
import type {DeepFile} from './deep-review.ts'
// eslint-disable-next-line import/extensions
import {verifyPullRequestPatch, type PullRequestDiffFile} from './pr-files.ts'
// eslint-disable-next-line import/extensions
import {parseRepoArchive, type RepoSnapshot} from './repo-snapshot.ts'

const MAX_GUIDELINE_CHARS = 12000
const GUIDELINE_FILES = ['REVIEW.md', 'AGENTS.md', 'CLAUDE.md']
const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'
/** What may surround a table: comments, includes, namespaces, declarations. */
const TABLE_FRAME = [
  /^[+-]\s*\/\/.*[^\\]$/,
  /^[+-]\s*#\s*(?:pragma|include)\b.*$/,
  /^[+-]\s*namespace(?:\s+\w+)?\s*\{$/,
  /^[+-]\s*\}[\s;]*\/\/.*[^\\]$/,
  /^[+-][\w\s:*[\]]+=\s*[{[][\w\s,.{}&-]*;?$/
]
const BINARY_FILE =
  /\.(?:png|jpe?g|gif|bmp|ico|webp|tiff?|pdf|zip|gz|tgz|xz|bz2|7z|rar|jar|wasm|bin|hex|elf|exe|dll|so|dylib|a|o|lib|obj|class|pyc|ttf|otf|woff2?|eot|mp[34]|wav|ogg|flac|avi|mov|webm|docx?|xlsx?|pptx?|db|sqlite)$/i

/** Every method throws on failure; only `content` maps "not found" to null. */
export interface RepoReader {
  // eslint-disable-next-line no-unused-vars
  archive(sha: string): Promise<Uint8Array>
  // eslint-disable-next-line no-unused-vars
  mergeBase(base: string, head: string): Promise<string>
  /** Blob SHA by path for every file, or null if GitHub cut the list. */
  // eslint-disable-next-line no-unused-vars
  blobs(sha: string): Promise<ReadonlyMap<string, string> | null>
  // eslint-disable-next-line no-unused-vars
  content(path: string, sha: string): Promise<string | null>
}

export type DeepSourceFile = PullRequestDiffFile & {
  sha?: string | null
  previous_filename?: string
}

export interface CollectedInput {
  files: DeepFile[]
  noTextChange: string[]
  /** Generated number tables, not sent to the model. */
  dataTables: string[]
  incomplete: string[]
  repo: RepoSnapshot
  guidelines: string
  // eslint-disable-next-line no-unused-vars
  readBaseFile: (path: string) => Promise<string | null>
}

/**
 * GitHub reports +0/-0 without a patch for renames, mode changes, empty files
 * and binaries, but also for source files it wrongly classifies as binary.
 */
export function hasHiddenChange(
  file: DeepSourceFile,
  baseBlobs: ReadonlyMap<string, string> | null
): boolean {
  if (file.additions !== 0 || file.deletions !== 0) return true
  if (file.status === 'removed' || file.sha === EMPTY_BLOB) return false
  // Without the list, take GitHub's word that a rename changed nothing.
  if (baseBlobs === null && file.status === 'renamed') return false
  const before = baseBlobs?.get(file.previous_filename ?? file.filename)
  if (before !== undefined && before === file.sha) return false
  return !BINARY_FILE.test(file.filename)
}

/**
 * Long tables of numbers, such as embedded fonts and images. No model finds a
 * defect by reading them, yet they can cost more than all the real code.
 */
export function isDataTable(patch: string): boolean {
  const changed = patch
    .split('\n')
    .filter(line => /^[+-]/.test(line) && line.trim().length > 1)
  // Two linear steps: a combined pattern could backtrack forever on a hostile
  // line.
  const isData = (line: string): boolean =>
    /^[+-][-\d.eE\s{}()[\],;]+$/.test(line.replace(/0[xX][\da-fA-F]+/g, '0'))
  const rest = changed.filter(line => !isData(line))
  return (
    changed.length - rest.length >= 100 &&
    rest.length <= changed.length * 0.1 &&
    // One line of real code is enough to need a review.
    rest.every(line => TABLE_FRAME.some(frame => frame.test(line)))
  )
}

export async function collectDeepInput(request: {
  reader: RepoReader
  selected: readonly DeepSourceFile[]
  baseSha: string
  headSha: string
  maxFiles: number
  // eslint-disable-next-line no-unused-vars
  warn: (message: string) => void
}): Promise<CollectedInput> {
  const {reader, baseSha, headSha, maxFiles, warn} = request
  const [archive, headBlobs, mergeBase] = await Promise.all([
    reader.archive(headSha),
    reader.blobs(headSha),
    // The PR diff starts here, not at the tip of the base branch.
    reader.mergeBase(baseSha, headSha)
  ])
  const baseBlobs = await reader.blobs(mergeBase)
  const parsed = parseRepoArchive(archive)
  // git archive drops export-ignore files; disclose them instead.
  const omitted = new Set(parsed.omitted)
  if (headBlobs === null) {
    warn('Repository too large to list; hidden files may go unmentioned')
  }
  for (const path of headBlobs?.keys() ?? []) {
    if (!parsed.files.has(path)) omitted.add(path)
  }

  const files: DeepFile[] = []
  const noTextChange: string[] = []
  const dataTables: string[] = []
  const incomplete: string[] = []
  for (const file of request.selected) {
    if (typeof file.patch !== 'string' || !file.patch.trim()) {
      if (hasHiddenChange(file, baseBlobs)) {
        incomplete.push(`${file.filename} (GitHub returned no diff)`)
      } else {
        noTextChange.push(file.filename)
      }
      continue
    }
    try {
      verifyPullRequestPatch(file)
    } catch {
      incomplete.push(`${file.filename} (truncated diff)`)
      continue
    }
    if (isDataTable(file.patch)) {
      dataTables.push(file.filename)
      continue
    }
    if (maxFiles > 0 && files.length >= maxFiles) {
      incomplete.push(`${file.filename} (max_files limit)`)
    } else {
      files.push({
        path: file.filename,
        patch: file.patch,
        previousPath: file.previous_filename
      })
    }
  }

  let guidelines = ''
  try {
    for (const path of GUIDELINE_FILES) {
      // Maintainer rules come from the trusted base branch, never the PR.
      const content = await reader.content(path, baseSha)
      if (content) {
        guidelines = content.slice(0, MAX_GUIDELINE_CHARS)
        break
      }
    }
  } catch {
    warn('Project guidelines could not be read; reviewing without them')
  }
  return {
    files,
    noTextChange,
    dataTables,
    incomplete,
    repo: {files: parsed.files, omitted},
    guidelines,
    readBaseFile: async path => reader.content(path, mergeBase)
  }
}

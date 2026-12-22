/** Finds earlier deep-review comments whose cited line is gone from the PR. */
import {createHash} from 'node:crypto'
// eslint-disable-next-line import/extensions
import {sourceLines, type RepoSnapshot} from './repo-snapshot.ts'

const PREFIX = 'coderabbit:deep-finding-v1:'
export const OUTDATED_MARKER = '<!-- coderabbit:deep-outdated-v1 -->'
const MAX_OUTDATED = 30

/** Stable across rewording: same file, same rule, same cited line. */
export function deepMarker(path: string, rule: string, line: string): string {
  const key = JSON.stringify([path, rule, line.trim().replace(/\s+/g, ' ')])
  return `<!-- ${PREFIX}${createHash('sha256').update(key).digest('hex')} -->`
}

export interface PostedComment {
  id: number
  path: string
  body?: string | null
  user?: {login?: string} | null

  in_reply_to_id?: number | null
}

export interface ReviewedState {
  botLogin: string
  repo: RepoSnapshot
  /** Every file the PR changes, by its current path. */
  changedPaths: readonly string[]
  /** Files the model finished in this run. */
  reviewedFiles: readonly string[]
  /** What this run reports, whether or not it was posted before. */
  findings: readonly {path: string; message: string}[]
  /** Lesser points of this run, each starting with "path:line:". */
  minor: readonly string[]
}

const ruleOf = (body: string): string | undefined =>
  /^\*\*(?:HIGH|MEDIUM|LOW) \/ ([A-Z][A-Z0-9_]*)\*\*$/m.exec(body)?.[1]

/**
 * A changed line does not prove a fix. A comment counts as outdated only if
 * this run reviewed the file again and found nothing of the same kind in it.
 * Threads with a reply are left to the people in them.
 */
export function findOutdated<T extends PostedComment>(
  comments: readonly T[],
  state: ReviewedState
): T[] {
  const answered = new Set(comments.map(comment => comment.in_reply_to_id))
  const reviewed = new Set(state.reviewedFiles)
  const reported = new Set(
    state.findings.map(item => `${ruleOf(item.message)} ${item.path}`)
  )
  const {files, omitted} = state.repo
  return comments
    .filter(({id, path, body, user, in_reply_to_id: parent}) => {
      const rule = ruleOf(body ?? '')
      if (
        !body ||
        !rule ||
        parent ||
        answered.has(id) ||
        user?.login !== state.botLogin ||
        !body.includes(PREFIX) ||
        body.includes(OUTDATED_MARKER) ||
        omitted.has(path) ||
        reported.has(`${rule} ${path}`) ||
        state.minor.some(point => point.startsWith(`${path}:`))
      ) {
        return false
      }
      const exists = files.has(path)
      if (exists && !reviewed.has(path)) return false
      // A missing file may have been renamed, so its line may live elsewhere.
      const places = exists ? [path] : state.changedPaths
      return !places.some(place =>
        sourceLines(files.get(place) ?? '').some(line =>
          body.includes(deepMarker(path, rule, line))
        )
      )
    })
    .slice(0, MAX_OUTDATED)
}

export function outdatedBody(body: string, headSha: string): string {
  return `> **Outdated:** the cited line is gone as of ${headSha.slice(
    0,
    7
  )}, and a new review of the code did not report this again.\n\n${body.trimEnd()}\n${OUTDATED_MARKER}`
}

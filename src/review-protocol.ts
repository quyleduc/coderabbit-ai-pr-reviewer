import type {ChangedLineIndex} from './diff-hunks'

export type FindingSeverity = 'high' | 'medium' | 'low'

export interface StructuredReviewComment {
  startLine: number
  endLine: number
  severity: FindingSeverity
  evidence?: string
  message: string
}

export interface StructuredReviewResult {
  reviewedHunks: number[]
  cleanHunks: number[]
  comments: StructuredReviewComment[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function requireFields(
  value: unknown,
  fields: readonly string[],
  label: string
): asserts value is Record<string, unknown> {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== fields.length ||
    !fields.every(field => Object.prototype.hasOwnProperty.call(value, field))
  ) {
    throw new Error(`Invalid ${label} schema fields`)
  }
}

function parseJsonResponse(text: string): unknown {
  if (text.length > 262144)
    throw new Error('Review protocol exceeds response size limit')
  let raw = text.trim()
  const fenced = /^\x60{3}(?:json)?\s*\n([\s\S]*?)\n\x60{3}$/i.exec(raw)
  if (fenced) raw = fenced[1]
  try {
    return JSON.parse(raw) as unknown
  } catch {
    throw new Error('Review protocol requires one valid JSON object')
  }
}

export function addedSourceLines(diff: string): {
  texts: Map<number, string>
  counts: Map<string, number>
  hunks: number
} {
  const texts = new Map<number, string>()
  const counts = new Map<string, number>()
  let cursor = 0
  let hunks = 0
  for (const source of diff.split(/\r?\n/)) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(source)
    if (header) {
      cursor = Number(header[1])
      hunks++
    } else if (hunks > 0 && source.startsWith('+')) {
      if (texts.has(cursor)) throw new Error('Overlapping diff hunks')
      const lineText = source.slice(1).trim()
      const norm = lineText.replace(/\s+/g, ' ')
      texts.set(cursor, lineText)
      counts.set(norm, (counts.get(norm) ?? 0) + 1)
      cursor++
    } else if (hunks > 0 && source.startsWith(' ')) {
      cursor++
    }
  }
  return {texts, counts, hunks}
}

function sanitizeProseSegment(text: string): string {
  return text
    .replace(
      /!?\[([^\]]*)\]\(\s*(?:https?:|\/\/|data:|javascript:)[^)]*\)/gi,
      '$1'
    )
    .replace(/<\/?[a-zA-Z][^>]*>|<!--[\s\S]*?-->/g, '')
    .replace(/@([a-zA-Z0-9_-]+)/g, '$1')
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) backslashes++
  return backslashes % 2 === 1
}

/** A fence closes on a line of its own with at least as many backticks. */
function findClosingFence(
  text: string,
  start: number,
  openLen: number
): number {
  const closing = /\n {0,3}(`{3,})[ \t\r]*(?=\n|$)/g
  closing.lastIndex = start
  let match: RegExpExecArray | null
  while ((match = closing.exec(text)) !== null) {
    if (match[1].length >= openLen) return closing.lastIndex
  }
  return -1
}

function findClosingBackticks(
  text: string,
  start: number,
  openLen: number
): number {
  let j = start
  while (j < text.length) {
    if (text[j] === '\n') return -1
    if (text[j] !== '`') {
      j++
      continue
    }
    let runLen = 0
    while (j + runLen < text.length && text[j + runLen] === '`') runLen++
    if (runLen === openLen) return j + runLen
    j += runLen
  }
  return -1
}

export function sanitizeFindingMessage(raw: string): string {
  const text = raw.trim()
  let out = ''
  let proseStart = 0
  let i = 0
  while (i < text.length) {
    if (text[i] !== '`' || isEscaped(text, i)) {
      i++
      continue
    }
    let openLen = 0
    while (i + openLen < text.length && text[i + openLen] === '`') openLen++
    // A backtick later on the opening line makes it inline code, not a fence.
    const isFence =
      openLen >= 3 &&
      (i === 0 || text[i - 1] === '\n') &&
      /^[^`\n]*(?:\n|$)/.test(text.slice(i + openLen))
    const end = isFence
      ? findClosingFence(text, i + openLen, openLen)
      : findClosingBackticks(text, i + openLen, openLen)
    if (end === -1) {
      i += openLen
      continue
    }
    out += sanitizeProseSegment(text.slice(proseStart, i))
    out += text.slice(i, end)
    proseStart = end
    i = end
  }
  const sanitized = out + sanitizeProseSegment(text.slice(proseStart))
  // Neutralize spoofed dedup markers even inside backticks/fences.
  return sanitized.replace(/coderabbit:(?=[a-z])/gi, 'coderabbit\u200b:')
}

/**
 * Strict model-to-publisher contract:
 * - exactly one verdict per packed hunk (no silent missing coverage)
 * - every proposed finding is on an added line of its own hunk
 * - evidence must match the corresponding source line in the supplied diff
 * - no dependency on model verbosity, Markdown headings or extra properties
 */
export function processStructuredReview(
  response: string,
  changed: ChangedLineIndex,
  diff: string,
  packedHunks: number
): StructuredReviewResult {
  if (
    !changed.valid ||
    !Number.isSafeInteger(packedHunks) ||
    packedHunks < 1 ||
    packedHunks > changed.hunks.length ||
    !diff.trim()
  ) {
    throw new Error('Invalid diff or expected hunk count')
  }
  const root = parseJsonResponse(response)
  requireFields(root, ['version', 'hunks'], 'review root')
  if (root.version !== 1) throw new Error('Unsupported review protocol version')
  if (!Array.isArray(root.hunks)) throw new Error('Invalid hunks array')
  if (root.hunks.length !== packedHunks) {
    throw new Error('Missing or excess hunk verdicts')
  }

  const added = addedSourceLines(diff)
  if (added.hunks !== changed.hunks.length) {
    throw new Error('Diff hunk count mismatch')
  }
  const seen = new Set<number>()
  const cleanHunks: number[] = []
  const comments: StructuredReviewComment[] = []
  for (const rawHunk of root.hunks) {
    requireFields(rawHunk, ['id', 'status', 'findings'], 'hunk')
    if (
      typeof rawHunk.id !== 'string' ||
      !/^h(?:0|[1-9]\d*)$/.test(rawHunk.id)
    ) {
      throw new Error('Invalid hunk id')
    }
    const hunkIndex = Number(rawHunk.id.slice(1))
    if (!Number.isSafeInteger(hunkIndex) || hunkIndex >= packedHunks) {
      throw new Error('Unexpected hunk id')
    }
    if (seen.has(hunkIndex)) throw new Error('Duplicate hunk id')
    seen.add(hunkIndex)
    if (rawHunk.status !== 'clean' && rawHunk.status !== 'issues') {
      throw new Error('Invalid hunk status')
    }
    if (!Array.isArray(rawHunk.findings) || rawHunk.findings.length > 20) {
      throw new Error('Invalid findings array')
    }
    if (
      (rawHunk.status === 'clean' && rawHunk.findings.length > 0) ||
      (rawHunk.status === 'issues' && rawHunk.findings.length === 0)
    ) {
      throw new Error('Hunk status and findings disagree')
    }
    if (rawHunk.status === 'clean') cleanHunks.push(hunkIndex)
    for (const finding of rawHunk.findings) {
      requireFields(
        finding,
        ['line', 'rule_id', 'severity', 'message', 'evidence'],
        'finding'
      )
      if (!Number.isSafeInteger(finding.line) || (finding.line as number) < 1) {
        throw new Error('Invalid finding line')
      }
      const line = finding.line as number
      if (!changed.hunks[hunkIndex].addedLines.includes(line)) {
        throw new Error('Finding line is not an added line in its hunk')
      }
      if (
        typeof finding.evidence !== 'string' ||
        !finding.evidence.trim() ||
        finding.evidence.trim() !== added.texts.get(line)
      ) {
        throw new Error('Finding evidence does not match added source line')
      }
      if (
        typeof finding.rule_id !== 'string' ||
        !/^[A-Z][A-Z0-9_]{2,63}$/.test(finding.rule_id)
      ) {
        throw new Error('Invalid rule_id')
      }
      if (
        finding.severity !== 'high' &&
        finding.severity !== 'medium' &&
        finding.severity !== 'low'
      ) {
        throw new Error('Invalid severity')
      }
      if (
        typeof finding.message !== 'string' ||
        finding.message.trim().length < 8 ||
        finding.message.length > 1200
      ) {
        throw new Error('Invalid finding message')
      }
      const sanitizedMessage = sanitizeFindingMessage(finding.message)
      if (sanitizedMessage.length < 8) {
        throw new Error('Invalid finding message')
      }
      const trimmedEvidence = finding.evidence.trim()
      const normEvidence = trimmedEvidence.replace(/\s+/g, ' ')
      const isUniqueEvidence = (added.counts.get(normEvidence) ?? 0) <= 1
      comments.push({
        startLine: line,
        endLine: line,
        severity: finding.severity,
        // Repeated lines fall back to exact-match dedup so distinct locations aren't collapsed.
        ...(isUniqueEvidence ? {evidence: trimmedEvidence} : {}),
        message: `**${String(finding.severity).toUpperCase()} / ${
          finding.rule_id
        }**\n\n${sanitizedMessage}`
      })
    }
  }
  return {
    reviewedHunks: [...seen].sort((a, b) => a - b),
    cleanHunks: cleanHunks.sort((a, b) => a - b),
    comments
  }
}

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  high: 0,
  medium: 1,
  low: 2
}

export function selectTopFindings<
  T extends {
    path: string
    startLine: number
    endLine: number
    severity: FindingSeverity
    message: string
  }
>(findings: readonly T[], cap: number): {selected: T[]; omitted: number} {
  const sorted = [...findings].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
      a.startLine - b.startLine ||
      a.endLine - b.endLine ||
      (a.message < b.message ? -1 : a.message > b.message ? 1 : 0)
  )
  const selected = sorted.slice(0, Math.max(0, cap))
  return {selected, omitted: Math.max(0, sorted.length - selected.length)}
}

export interface RepairTokenBudget {
  maxTokens: number
  countTokens: (
    // eslint-disable-next-line no-unused-vars
    text: string
  ) => number
}

export function buildStructuredRepairPrompt(
  reviewPrompt: string,
  previousResponse: string,
  errorMessage: string,
  tokenBudget?: RepairTokenBudget
): string {
  const header = `Your previous JSON review response failed validation (${errorMessage}).
Reply with ONLY one valid JSON object matching {"version":1,"hunks":[{"id":"h0","status":"clean"|"issues","findings":[...]}]} with exact source evidence from the diff below.`
  const full = `${header}

Previous invalid response:
${previousResponse.slice(0, 4000)}

Original review request (with diff):
${reviewPrompt}`
  if (
    tokenBudget !== undefined &&
    tokenBudget.countTokens(full) > tokenBudget.maxTokens
  ) {
    const fallback = `${header}

Original review request (with diff):
${reviewPrompt}`
    if (tokenBudget.countTokens(fallback) > tokenBudget.maxTokens) {
      throw new Error('Repair prompt exceeds token budget')
    }
    return fallback
  }
  return full
}

export async function runStructuredReviewWithRepair(
  reviewPrompt: string,
  validate: (
    // eslint-disable-next-line no-unused-vars
    response: string
  ) => StructuredReviewResult,
  chat: (
    // eslint-disable-next-line no-unused-vars
    prompt: string
  ) => Promise<string>,
  onRepairAttempt?: () => void,
  tokenBudget?: RepairTokenBudget
): Promise<StructuredReviewResult | null> {
  const response = await chat(reviewPrompt)
  if (response === '') return null
  try {
    return validate(response)
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'invalid schema'
    const repairPrompt = buildStructuredRepairPrompt(
      reviewPrompt,
      response,
      reason,
      tokenBudget
    )
    onRepairAttempt?.()
    const repaired = await chat(repairPrompt)
    if (repaired === '') {
      throw new Error('Empty repair response')
    }
    return validate(repaired)
  }
}

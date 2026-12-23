import {createAgentSession} from '../src/agent-llm.ts'
import {collectDeepInput} from '../src/deep-collect.ts'
import {runDeepReview} from '../src/deep-review.ts'
import {classifyShadowFailure} from '../src/shadow-errors.ts'
import {createGitHubReader} from './github-reader.mjs'

const MAX_OUTPUT_TOKENS = 16000
const CONTEXT_TOKENS = 128000

/**
 * The same review as `review_mode: deep`, without publishing. PR code is only
 * held in memory as text. Returned reasons are fixed codes plus file names.
 */
export async function runShadowDeep({repository, token, pr, files, connection, model, deadline}) {
  const reasons = new Set()
  const input = await collectDeepInput({
    reader: createGitHubReader(repository, token),
    selected: files, baseSha: pr.base.sha, headSha: pr.head.sha, maxFiles: 0,
    warn: () => reasons.add('snapshot_warning')
  })
  const review = await runDeepReview({
    title: pr.title ?? '', description: pr.body ?? '', files: input.files,
    unreviewable: [...input.noTextChange, ...input.dataTables, ...input.incomplete],
    repo: input.repo, readBaseFile: input.readBaseFile, guidelines: input.guidelines,
    language: 'en-US', passes: 2,
    maxContextTokens: CONTEXT_TOKENS - MAX_OUTPUT_TOKENS - 8000,
    createSession: (system, tools) => {
      const session = createAgentSession({
        connection, model, system, tools, maxOutputTokens: MAX_OUTPUT_TOKENS,
        timeoutMs: 300000, retries: 1, retryRateLimits: false
      })
      return {...session, next: async () => {
        if (Date.now() > deadline) throw new Error('time_limit')
        return session.next()
      }}
    },
    log: message => {
      const failure = /^(Deep review session|Finding verification) (?:failed|incomplete): (.*)$/s.exec(message)
      if (!failure) return
      if (failure[1] === 'Finding verification') reasons.add('verification_incomplete')
      const code = classifyShadowFailure(new Error(failure[2]))
      if (code !== 'shadow_review_failed') reasons.add(code)
    }
  })
  const missing = [...input.incomplete, ...review.incomplete].map(entry => entry.replace(/ \([^()]*\)$/, ''))
  const patches = new Map(input.files.map(file => [file.path, file.patch]))
  return {
    filesReviewed: review.reviewedFiles.length,
    hunksReviewed: review.reviewedFiles.reduce((sum, path) =>
      sum + (patches.get(path)?.match(/^@@ /gm)?.length ?? 0), 0),
    // Nothing to read in them, so they do not count as missed.
    filesWithoutText: input.noTextChange.length + input.dataTables.length,
    findings: review.findings.map(finding => ({
      path: finding.path,
      line: finding.startLine,
      severity: finding.severity,
      ruleId: /^\*\*[A-Z]+ \/ ([A-Z][A-Z0-9_]*)\*\*/.exec(finding.message)?.[1] ?? 'OTHER_DEFECT',
      verified: finding.verified,
      message: finding.message.replace(/^\*\*[^\n]+\*\*\n\n/, '').replace(/\s*<!--[^>]*-->\s*$/, '')
    })),
    minor: review.minor,
    rejected: review.rejected,
    invalid: review.invalid,
    usage: review.usage,
    incompleteReasons: [...reasons, ...[...new Set(missing)].map(path => 'deep_incomplete:' + path)]
  }
}

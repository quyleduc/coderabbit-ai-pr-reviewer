import {createAgentSession} from '../src/agent-llm.ts'
import {collectDeepInput} from '../src/deep-collect.ts'
import {runDeepReview} from '../src/deep-review.ts'
import {resolveLlmConnection} from '../src/llm-provider.ts'
import {classifyShadowFailure} from '../src/shadow-errors.ts'
import {createGitHubReader} from './github-reader.mjs'

// Thinking counts too: Gemini often hit 16000 and had to answer again.
const MAX_OUTPUT_TOKENS = 32000
const CONTEXT_TOKENS = 128000

/** Reads "provider=model,provider=model" and keeps the providers that have a key. */
export function shadowCandidates(list, env) {
  return list.split(',').map(entry => entry.trim()).filter(Boolean).flatMap(entry => {
    const split = entry.indexOf('=')
    const provider = entry.slice(0, split)
    if (split < 1 || split === entry.length - 1) throw new Error('setup')
    if (!env[provider.toUpperCase().replace(/-/g, '_') + '_API_KEY']?.trim()) return []
    return [{provider, model: entry.slice(split + 1), connection: resolveLlmConnection(provider, env)}]
  })
}

/** Tries the next provider when one fails, and returns the attempt that reviewed most. */
export async function runShadowWithFallback(candidates, input) {
  const failed = attempt => attempt.incompleteReasons.some(reason =>
    /^(?:provider_|verification_incomplete)/.test(reason))
  const score = attempt => attempt.filesReviewed * 2 +
    (attempt.incompleteReasons.includes('verification_incomplete') ? 0 : 1)
  const attempts = []
  let best
  for (const {provider, model, connection} of candidates) {
    if (best && Date.now() > input.deadline) break
    // Google limits free use per minute as well as per day and is often
    // overloaded (HTTP 503), so waiting can help.
    const result = {provider, model, ...await runShadowDeep({
      ...input, connection, model, waitForRateLimit: provider === 'gemini'
    })}
    attempts.push({provider, model, filesReviewed: result.filesReviewed, incompleteReasons: result.incompleteReasons})
    if (!best || score(result) > score(best)) best = result
    if (!failed(result)) {
      best = result
      break
    }
  }
  return {...best, attempts}
}

/**
 * The same review as `review_mode: deep`, without publishing. PR code is only
 * held in memory as text. Returned reasons are fixed codes plus file names.
 */
export async function runShadowDeep({repository, token, pr, files, connection, model, deadline, waitForRateLimit = false}) {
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
    // One pass found as much as two in trials and needs a third fewer requests.
    language: 'en-US', passes: 1,
    maxContextTokens: CONTEXT_TOKENS - MAX_OUTPUT_TOKENS - 8000,
    createSession: (system, tools) => {
      const session = createAgentSession({
        connection, model, system, tools, maxOutputTokens: MAX_OUTPUT_TOKENS,
        timeoutMs: waitForRateLimit ? 180000 : 300000, retries: waitForRateLimit ? 3 : 1,
        retryRateLimits: waitForRateLimit, rateLimitDelayMs: 60000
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

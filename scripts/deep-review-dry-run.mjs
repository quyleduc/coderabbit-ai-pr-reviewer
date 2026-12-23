/**
 * Runs deep review on one pull request and prints the result.
 * Only GET requests are sent to GitHub: nothing is posted.
 *
 *   GITHUB_TOKEN=... LLM_API_KEY=... LLM_BASE_URL=https://gateway/v1 LLM_MODEL=id \
 *     node --experimental-strip-types scripts/deep-review-dry-run.mjs owner/repo 12
 *
 * PLAN=1 prints the size of the first requests and calls no model (no key needed).
 * Instead of a number, "base...head" reviews any two refs without a pull request.
 * SUGGEST_FIXES=1 also asks for fixes.
 * Optional: LLM_PROVIDER (default openai-compatible), LLM_API_PROTOCOL (default auto),
 * LLM_MAX_OUTPUT_TOKENS (default 16000), LLM_CONTEXT_TOKENS (default 128000), REVIEW_LANGUAGE (default en-US).
 */
import {createAgentSession} from '../src/agent-llm.ts'
import {collectDeepInput} from '../src/deep-collect.ts'
import {runDeepReview} from '../src/deep-review.ts'
import {resolveLlmConnection} from '../src/llm-provider.ts'
import {loadCompletePullRequestFiles} from '../src/pr-files.ts'

const env = process.env
const [repository = '', number = ''] = process.argv.slice(2)
if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^(?:[1-9]\d*|[\w./-]+?\.\.\.[\w./-]+)$/.test(number) || !(env.LLM_MODEL || env.PLAN)) {
  console.error('Usage: LLM_MODEL=id [...] deep-review-dry-run.mjs owner/repo pr-number')
  process.exit(2)
}
const connection = env.PLAN ? null : resolveLlmConnection(
  env.LLM_PROVIDER || 'openai-compatible', env, env.LLM_BASE_URL || '', env.LLM_API_PROTOCOL || 'auto'
)

const get = async (path, accept = 'application/vnd.github+json') => {
  const response = await fetch(`https://api.github.com/repos/${repository}${path}`, {
    headers: {accept, ...(env.GITHUB_TOKEN ? {authorization: `Bearer ${env.GITHUB_TOKEN}`} : {})},
    signal: AbortSignal.timeout(120000)
  })
  if (response.status === 404 && path.startsWith('/contents/')) return null
  if (!response.ok) throw new Error(`GitHub HTTP ${response.status} for ${path.split('?')[0]}`)
  return response
}
const json = async path => (await get(path)).json()

const range = number.includes('...') ? await json(`/compare/${number}`) : null
if (range?.files.length >= 300) throw new Error('GitHub lists at most 300 files for a comparison')
const pr = range
  ? {title: number, body: '', base: {sha: range.base_commit.sha}, head: {sha: range.commits.at(-1).sha}}
  : await json(`/pulls/${number}`)
const all = range?.files ?? await loadCompletePullRequestFiles(pr.changed_files, (page, size) =>
  json(`/pulls/${number}/files?per_page=${size}&page=${page}`))
const skip = /^(?:dist|vendor)\/|(?:^|\/)(?:package-lock\.json|[^/]+\.(?:lock|wasm|min\.js))$/
const reader = {
  archive: async sha => new Uint8Array(await (await get(`/tarball/${sha}`)).arrayBuffer()),
  mergeBase: async (base, head) => (await json(`/compare/${base}...${head}?per_page=1`)).merge_base_commit.sha,
  blobs: async sha => {
    const {tree, truncated} = await json(`/git/trees/${sha}?recursive=1`)
    return truncated ? null : new Map(tree.filter(entry => entry.type === 'blob').map(entry => [entry.path, entry.sha]))
  },
  content: async (path, sha) =>
    (await get(`/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${sha}`,
      'application/vnd.github.raw+json'))?.text() ?? null
}
const input = await collectDeepInput({
  reader, selected: all.filter(file => !skip.test(file.filename)), baseSha: pr.base.sha, headSha: pr.head.sha,
  maxFiles: 0, warn: message => console.error(message)
})
const maxOutputTokens = Number(env.LLM_MAX_OUTPUT_TOKENS) || 16000

const planSession = (system, tools) => {
  let chars = system.length + JSON.stringify(tools).length
  return {
    addUser: text => { chars += text.length },
    addToolResults: () => {},
    next: async () => {
      console.error(`first request: about ${Math.round(chars / 3.5)} tokens; each extra turn resends it`)
      return {stop: 'tools', usage: {input: 0, cachedInput: 0, output: 0},
        calls: [{id: 'plan', name: 'submit_review', input: {summary: '', findings: []}}]}
    }
  }
}
console.error(`Reviewing ${input.files.length} files of ${repository}#${number}; nothing will be posted.`)
let turns = 0
const result = await runDeepReview({
  title: pr.title, description: pr.body ?? '', files: input.files,
  unreviewable: [...input.noTextChange, ...input.dataTables, ...input.incomplete], repo: input.repo,
  readBaseFile: input.readBaseFile, guidelines: input.guidelines,
  maxContextTokens: (Number(env.LLM_CONTEXT_TOKENS) || 128000) - maxOutputTokens - 8000,
  suggestFixes: env.SUGGEST_FIXES === '1',
  passes: env.DEEP_PASSES === '1' ? 1 : 2,
  language: env.REVIEW_LANGUAGE || 'en-US',
  log: message => console.error(message),
  createSession: (system, tools) => {
    if (env.PLAN) return planSession(system, tools)
    const session = createAgentSession({
      connection, model: env.LLM_MODEL, system, tools,
      maxOutputTokens, timeoutMs: 360000, retries: 2, rateLimitDelayMs: 20000,
      retryRateLimits: env.LLM_PROVIDER !== 'freemodel' && !env.LLM_MODEL.endsWith(':free')
    })
    return {...session, next: async () => {
      const turn = await session.next()
      console.error(`turn ${++turns}: ${turn.calls.map(call => call.name).join(', ') || turn.stop}`)
      return turn
    }}
  }
})
console.log(result.summaries.join('\n\n'))
if (env.SHOW_CHECKS) console.log('\nChecks:\n' + result.checks.join('\n'))
for (const finding of result.findings) {
  console.log(`\n--- ${finding.path}:${finding.startLine}\n${finding.message}`)
}
for (const point of result.minor) console.log(`minor: ${point}`)
console.log('\n' + JSON.stringify({
  findings: result.findings.length, minor: result.minor.length, rejected: result.rejected, invalid: result.invalid,
  reviewed: result.reviewedFiles.length, noTextChange: input.noTextChange, dataTables: input.dataTables,
  incomplete: [...input.incomplete, ...result.incomplete], turns, usage: result.usage
}, null, 2))

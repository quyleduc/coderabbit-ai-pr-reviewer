import {info, setFailed, warning} from '@actions/core'
// eslint-disable-next-line camelcase
import {context as github_context} from '@actions/github'
import {createAgentSession} from './agent-llm'
import {
  Commenter,
  formatReviewCommentBody,
  SHORT_SUMMARY_END_TAG,
  SHORT_SUMMARY_START_TAG,
  SUMMARIZE_TAG
} from './commenter'
import {
  collectDeepInput,
  type DeepSourceFile,
  type RepoReader
} from './deep-collect'
import {runDeepReview, type SessionFactory} from './deep-review'
import {fitSections, listSection, plainText} from './deep-text'
import {
  resolveLlmConnection,
  resolveVerifierModel,
  type VerifierModel
} from './llm-provider'
import {octokit} from './octokit'
import {type Options} from './options'
import {filterUnpublishedFindings} from './review-dedup'
import {selectTopFindings} from './review-protocol'

const MAX_DEEP_FINDINGS = 10
const MAX_SUMMARY_CHARS = 8000

export interface DeepReviewJob {
  selected: readonly DeepSourceFile[]
  ignored: readonly DeepSourceFile[]
  title: string
  description: string
  /** Appended to the summary comment only when coverage was complete. */
  completionMarker: string
  previousCommitsBlock: string
}

function githubReader(owner: string, repo: string): RepoReader {
  return {
    async archive(ref) {
      const response = await octokit.repos.downloadTarballArchive({
        owner,
        repo,
        ref
      })
      return new Uint8Array(response.data as unknown as ArrayBuffer)
    },
    async mergeBase(base, head) {
      const response = await octokit.repos.compareCommitsWithBasehead({
        owner,
        repo,
        basehead: `${base}...${head}`,
        // eslint-disable-next-line camelcase
        per_page: 1
      })
      return response.data.merge_base_commit.sha
    },
    async blobs(sha) {
      const response = await octokit.git.getTree({
        owner,
        repo,
        // eslint-disable-next-line camelcase
        tree_sha: sha,
        recursive: '1'
      })
      if (response.data.truncated) return null
      const blobs = new Map<string, string>()
      for (const entry of response.data.tree) {
        if (entry.type === 'blob' && entry.path && entry.sha) {
          blobs.set(entry.path, entry.sha)
        }
      }
      return blobs
    },
    async content(path, ref) {
      try {
        const response = await octokit.repos.getContent({
          owner,
          repo,
          path,
          ref,
          mediaType: {format: 'raw'}
        })
        if (typeof response.data !== 'string') return null
        return response.data as string
      } catch (error) {
        if ((error as {status?: number}).status === 404) return null
        throw new Error('GitHub could not return this file; try again')
      }
    }
  }
}

/** Runs the agent on the PR head and publishes whatever could be proven. */
export async function deepReview(
  commenter: Commenter,
  options: Options,
  job: DeepReviewJob
): Promise<void> {
  // eslint-disable-next-line camelcase
  const pr = github_context.payload.pull_request!
  // eslint-disable-next-line camelcase
  const {owner, repo} = github_context.repo
  const headSha: string = pr.head.sha
  const baseSha: string = pr.base.sha
  // A small window must keep room for the code, not only for the answer.
  const maxOutputTokens = Math.min(
    options.deepMaxOutputTokens,
    Math.floor(options.deepContextTokens / 4)
  )
  const maxContextTokens = options.deepContextTokens - maxOutputTokens - 8000
  if (maxContextTokens < 12000) {
    setFailed('deep_context_tokens is too small for deep review; use 27000+')
    return
  }

  const connection = resolveLlmConnection(
    options.llmProvider,
    process.env,
    options.apiBaseUrl,
    options.llmProtocol
  )
  let verifier: VerifierModel | null
  try {
    verifier = resolveVerifierModel(
      {provider: options.deepVerifyProvider, model: options.deepVerifyModel},
      {
        provider: options.llmProvider,
        connection,
        baseUrl: options.apiBaseUrl
      },
      process.env
    )
  } catch (error) {
    // Fixed strings about the setup; they never contain a key.
    setFailed(`Verifier model: ${(error as Error).message}`)
    return
  }
  const sessions =
    (
      provider: string,
      model: string,
      llm: typeof connection,
      canWait: boolean
    ): SessionFactory =>
    (system, tools) =>
      createAgentSession({
        connection: llm,
        model,
        system,
        tools,
        maxOutputTokens,
        timeoutMs: options.openaiTimeoutMS,
        retries: options.openaiRetries,
        retryRateLimits:
          canWait && provider !== 'freemodel' && !model.endsWith(':free'),
        rateLimitDelayMs: 20000
      })
  const input = await collectDeepInput({
    reader: githubReader(owner, repo),
    selected: job.selected,
    baseSha,
    headSha,
    maxFiles: options.maxFiles,
    warn: warning
  })
  const ignored = job.ignored.map(file => file.filename)
  const result = await runDeepReview({
    title: job.title,
    description: job.description,
    files: input.files,
    unreviewable: [
      ...input.noTextChange,
      ...input.dataTables,
      ...ignored,
      ...input.incomplete
    ],
    repo: input.repo,
    readBaseFile: input.readBaseFile,
    guidelines: input.guidelines,
    language: options.language,
    passes: options.deepPasses,
    suggestFixes: options.deepSuggestFixes,
    maxContextTokens,
    concurrency: options.openaiConcurrencyLimit,
    createSession: sessions(
      options.llmProvider,
      options.openaiHeavyModel,
      connection,
      true
    ),
    // At a rate limit the review model takes over, so waiting gains nothing.
    ...(verifier && {
      createVerifySession: sessions(
        verifier.provider,
        verifier.model,
        verifier.connection,
        false
      )
    }),
    log: warning
  })
  const incomplete = [...input.incomplete, ...result.incomplete]
  info(
    `Deep review tokens: input=${result.usage.input} (cached=${result.usage.cachedInput}), output=${result.usage.output}`
  )

  const current = await octokit.pulls.get({
    owner,
    repo,
    // eslint-disable-next-line camelcase
    pull_number: pr.number
  })
  if (current.data.head.sha !== headSha || current.data.base.sha !== baseSha) {
    setFailed('PR head/base changed; refusing stale review publication')
    return
  }

  const posted = await commenter.publishedBotCommentBodies(pr.number)
  const fresh = filterUnpublishedFindings(
    result.findings.filter(
      ({marker}) => !marker || !posted.some(body => body.includes(marker))
    ),
    posted,
    formatReviewCommentBody
  )
  // About half of unchecked findings are wrong, so they do not become comments.
  const {selected, omitted} = selectTopFindings(
    fresh.filter(finding => finding.verified),
    MAX_DEEP_FINDINGS
  )
  const unchecked = fresh.filter(finding => !finding.verified)
  for (const finding of selected) {
    await commenter.bufferReviewComment(
      finding.path,
      finding.startLine,
      finding.endLine,
      finding.message,
      finding.evidence
    )
  }

  let retired = 0
  const complete = incomplete.length === 0
  const render = (rows: number): string =>
    [
      complete
        ? ''
        : '> **Partial review:** some files were not fully reviewed.\n',
      `* New findings: ${selected.length}`,
      `* Already posted: ${result.findings.length - fresh.length}`,
      `* Rejected on verification: ${result.rejected}`,
      retired > 0 ? `* Earlier comments now outdated: ${retired}` : '',
      result.invalid > 0 ? `* Dropped, no source match: ${result.invalid}` : '',
      omitted > 0 ? `* Over the limit of ${MAX_DEEP_FINDINGS}: ${omitted}` : '',
      listSection(
        'Could not be verified, may be wrong; run the review again',
        unchecked.map(finding => finding.brief),
        400,
        rows
      ),
      listSection(
        'Minor points, not posted as comments',
        result.minor,
        400,
        rows
      ),
      listSection('Files reviewed', result.reviewedFiles, undefined, rows),
      listSection('Files not fully reviewed', incomplete, undefined, rows),
      listSection(
        'Files without a text change',
        input.noTextChange,
        undefined,
        rows
      ),
      listSection(
        'Number tables, not reviewed',
        input.dataTables,
        undefined,
        rows
      ),
      listSection('Files excluded by path_filters', ignored, undefined, rows)
    ]
      .filter(part => part !== '')
      .join('\n')
  const status = fitSections(render)

  // Valid findings are published even when other files failed; only the
  // completion marker depends on full coverage.
  const published =
    selected.length === 0 ||
    (await commenter.submitReview(pr.number, headSha, status))
  // A dropped finding may be the old one again, so then nothing is retired.
  if (published && result.invalid === 0) {
    retired = await commenter.retireOutdated(
      pr.number,
      {
        repo: input.repo,
        changedPaths: [...job.selected, ...job.ignored].map(
          file => file.filename
        ),
        // Both passes must have finished: either may have found the old one.
        reviewedFiles: result.reviewedFiles.filter(
          path => !incomplete.some(entry => entry.startsWith(`${path} (`))
        ),
        findings: result.findings,
        minor: result.minor
      },
      headSha
    )
  }
  const summary = plainText(result.summaries.join('\n\n')).slice(
    0,
    MAX_SUMMARY_CHARS
  )
  await commenter.comment(
    [
      '## Deep review',
      summary,
      fitSections(render),
      `${SHORT_SUMMARY_START_TAG}${summary}\n${SHORT_SUMMARY_END_TAG}`,
      complete && published && unchecked.length === 0
        ? job.completionMarker
        : job.previousCommitsBlock
    ]
      .filter(part => part !== '')
      .join('\n\n'),
    SUMMARIZE_TAG,
    'replace'
  )
  if (!published) setFailed('Deep review findings could not be published')
  else if (!complete) setFailed('Deep review incomplete; see summary comment')
}

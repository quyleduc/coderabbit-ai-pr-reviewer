import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

const workflow = readFileSync(
  new URL('../.github/workflows/read-only-pr-review-smoke.yml', import.meta.url),
  'utf8'
)
const script = readFileSync(
  new URL('../scripts/read-only-review-smoke.mjs', import.meta.url),
  'utf8'
)

test('smoke workflow uses pull_request instead of privileged pull_request_target', () => {
  assert.match(workflow, /^\s*pull_request:\s*$/m)
  assert.doesNotMatch(workflow, /pull_request_target/)
  assert.match(workflow, /permissions:\s*\n\s*contents: read\s*\n\s*pull-requests: read/)
  assert.doesNotMatch(workflow, /pull-requests: write/)
  assert.doesNotMatch(workflow, /OPENAI_API_KEY/)
})

test('checkout never persists credentials for synthetic PR review', () => {
  assert.match(workflow, /persist-credentials: false/)
  assert.match(workflow, /node-version: '22'/)
  assert.match(workflow, /read-only-review-smoke\.mjs/)
})

test('the smoke script has no network access and reports no mutation', () => {
  assert.doesNotMatch(script, /\bfetch\(|https?:\/\/|octokit/)
  assert.match(script, /realGitHubMutations:\s*0/)
})

test('untrusted PR-head smoke code never receives a GitHub token', () => {
  assert.doesNotMatch(workflow, /secrets\./)
  assert.equal(workflow.split('github.token').length, 2)
  // The one step with the token comes first, calls only gh, and only reads.
  const checkout = workflow.indexOf('actions/checkout')
  const step = workflow.slice(workflow.indexOf('steps:'), checkout)
  assert.match(step, /GH_TOKEN: \$\{\{ github\.token \}\}/)
  assert.doesNotMatch(step, /\bnode\b|npm|--method|-X |-f |-F |--input/)
  assert.doesNotMatch(workflow.slice(checkout), /TOKEN|\$\{\{/)
  assert.doesNotMatch(script, /GH_TOKEN|GITHUB_TOKEN|authorization/i)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

const workflow = readFileSync(new URL('../.github/workflows/openai-review.yml', import.meta.url), 'utf8')
const action = readFileSync(new URL('../action.yml', import.meta.url), 'utf8')

test('privileged PR review runs only trusted repository source', () => {
  assert.match(workflow, /^  pull_request:$/m)
  assert.match(workflow, /repository:\s*\$\{\{\s*github\.repository\s*\}\}/)
  assert.match(workflow, /ref:\s*\$\{\{\s*github\.event\.repository\.default_branch\s*\}\}/)
  assert.doesNotMatch(workflow, /github\.event\.pull_request\.head\.(?:repo|ref|sha)/)
})

test('reviews start in public repositories and Shadow runs trusted code only', () => {
  const shadow = readFileSync(new URL('../.github/workflows/pr-review-shadow.yml', import.meta.url), 'utf8')
  for (const text of [workflow, shadow]) {
    assert.doesNotMatch(text, /^\s*pull_request_target:/m)
    assert.match(text, /ref:\s*\$\{\{\s*github\.event\.repository\.default_branch\s*\}\}/)
  }
  assert.match(shadow, /head\.repo\.full_name == github\.repository/)
  assert.doesNotMatch(shadow, /event_name == 'pull_request_target'/)
  assert.doesNotMatch(shadow, /pull-requests: write/)
})

test('checkout does not persist GitHub token', () => {
  assert.match(workflow, /persist-credentials:\s*false/)
})

test('trusted source is rebuilt before executing the local action', () => {
  const checkout = workflow.indexOf('actions/checkout@v4')
  const build = workflow.indexOf('npm run package')
  const localAction = workflow.indexOf('uses: ./')
  assert.ok(checkout >= 0 && checkout < build && build < localAction)
})

test('JavaScript Action uses supported Node 24 runtime', () => {
  assert.match(action, /using:\s*'node24'/)
})

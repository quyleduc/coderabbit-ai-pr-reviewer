import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {existsSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {shadowCandidates} from '../scripts/shadow-deep.mjs'

const at = path => fileURLToPath(new URL(path, import.meta.url))

function shadow(env = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'shadow-run-'))
  writeFileSync(join(cwd, 'event.json'), '{"pull_request": {"number": 7}}')
  const {status, stdout, stderr} = spawnSync(process.execPath, ['--experimental-strip-types',
    '--import', new URL('./fixtures/shadow-api.mjs', import.meta.url).href, at('../scripts/live-pr-shadow.mjs')], {
    cwd, encoding: 'utf8', timeout: 60000,
    env: {PATH: process.env.PATH, GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 'gh-token', GITHUB_EVENT_PATH: join(cwd, 'event.json'),
      SHADOW_MODE: 'deep', LLM_PROVIDER: 'nvidia', LLM_MODEL: 'm', NVIDIA_API_KEY: 'llm-key', ...env}
  })
  return {status, output: stdout + stderr, report: existsSync(join(cwd, 'shadow-report.json')) && JSON.parse(readFileSync(join(cwd, 'shadow-report.json'), 'utf8'))}
}

test('deep Shadow reports a verified finding and writes nothing to GitHub', () => {
  const {status, output, report} = shadow()
  assert.equal(status, 0, output)
  assert.deepEqual([report.mode, report.status, report.filesReviewed, report.hunksReviewed], ['deep', 'complete', 1, 1])
  const [finding] = report.findings
  assert.deepEqual([finding.path, finding.line, finding.ruleId, finding.verified], ['src/run.c', 2, 'NULL_DEREF', true])
  assert.doesNotMatch(finding.message, /<!--|^\*\*[A-Z]+ \//)
  assert.doesNotMatch(output, /get returns NULL|gh-token|llm-key/)
})

test('deep Shadow fails with a fixed reason when the model refuses', () => {
  const {status, output, report} = shadow({FAKE_STATUS: '429'})
  assert.equal(status, 1)
  assert.deepEqual(report.incompleteReasons, ['provider_rate_limit', 'deep_incomplete:src/run.c'])
  assert.match(output, /::error::Shadow reviewed 0 of 1 files: provider_rate_limit, deep_incomplete/)
  assert.doesNotMatch(output + JSON.stringify(report), /secret provider text/)
})

const MODELS = 'gemini=g, nvidia=n, openrouter=o:free'

test('deep Shadow moves on to the next provider that has a key', () => {
  const env = {SHADOW_MODELS: MODELS, GEMINI_API_KEY: 'gem-key', FAKE_STATUS: '400', FAKE_HOST: 'generativelanguage.googleapis.com'}
  const {status, output, report} = shadow(env)
  assert.equal(status, 0, output)
  assert.deepEqual([report.status, report.provider, report.model, report.findings.length], ['complete', 'nvidia', 'n', 1])
  assert.deepEqual(report.attempts.map(a => [a.provider, a.filesReviewed]), [['gemini', 0], ['nvidia', 1]])
  assert.ok(report.attempts[0].incompleteReasons.includes('provider_http_400'))
  assert.doesNotMatch(output, /gem-key|llm-key|secret provider text/)
})

test('deep Shadow stays with the first provider when it works', () => {
  const {report} = shadow({SHADOW_MODELS: MODELS, GEMINI_API_KEY: 'gem-key'})
  assert.deepEqual([report.status, report.provider, report.attempts.length], ['complete', 'gemini', 1])
})

test('providers without a key are skipped and a malformed list is refused', () => {
  assert.deepEqual(shadowCandidates(MODELS, {OPENROUTER_API_KEY: 'k', GEMINI_API_KEY: ' '}).map(c => [c.provider, c.model]), [['openrouter', 'o:free']])
  assert.throws(() => shadowCandidates('gemini', {GEMINI_API_KEY: 'k'}), /setup/)
})

test('Shadow repeats a failed GitHub read and names a lasting failure', () => {
  assert.equal(shadow({FAKE_GITHUB: '502', FAKE_GITHUB_TIMES: '1'}).report.status, 'complete')
  const refused = shadow({FAKE_GITHUB: '403', FAKE_GITHUB_TIMES: '9'})
  assert.equal(refused.status, 1)
  assert.match(refused.output, /::error::Shadow did not run: github_http_403/)
})

test('Shadow says so when no provider has a key', () => {
  for (const env of [{SHADOW_MODELS: MODELS, NVIDIA_API_KEY: ''}, {LLM_PROVIDER: 'freemodel'}]) {
    assert.match(shadow(env).output, /::error::Shadow did not run: missing_provider_key/)
  }
})

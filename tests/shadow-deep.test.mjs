import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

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
  return {status, output: stdout + stderr, report: JSON.parse(readFileSync(join(cwd, 'shadow-report.json'), 'utf8'))}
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

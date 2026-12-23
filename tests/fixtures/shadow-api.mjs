// Preloaded into the Shadow script: a fake GitHub and a fake model.
import {execFileSync} from 'node:child_process'
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'shadow-'))
mkdirSync(join(root, 'o-r-1/src'), {recursive: true})
writeFileSync(join(root, 'o-r-1/src/run.c'), 'int run(void) {\n  return get()->timeout;\n}\n')
writeFileSync(join(root, 'o-r-1/src/get.c'), 'struct cfg *get(void) {\n  return NULL;\n}\n')
const tar = execFileSync('tar', ['-czf', '-', '-C', root, 'o-r-1'])
const [head, base] = ['a'.repeat(40), 'b'.repeat(40)]
const pull = {number: 7, state: 'open', title: 't', body: 'd', changed_files: 1,
  base: {ref: 'main', sha: base, repo: {full_name: 'o/r'}}, head: {sha: head, repo: {full_name: 'o/r'}}}
const file = {filename: 'src/run.c', status: 'modified', additions: 1, deletions: 1,
  patch: '@@ -1,3 +1,3 @@\n int run(void) {\n-  return 1;\n+  return get()->timeout;\n }'}
const proof = [{path: 'src/get.c', line: 2, quote: 'return NULL;'}]
const checks = Array.from({length: 8}, () => ({at: 'a', risk: 'r', result: 'ok'}))
const finding = {path: 'src/run.c', line: 2, evidence: 'return get()->timeout;', severity: 'high', rule_id: 'NULL_DEREF',
  problem: 'get returns NULL', trigger: 'any call', impact: 'crash', support: proof}
const answers = {
  submit_review: seen => ({checks, summary: 's', findings: seen ? [] : [finding]}),
  submit_verdicts: () => ({verdicts: [{id: 1, trace: 't', against: 'none', proof, verdict: 'confirmed', severity: 'medium', confidence: 95, duplicate_of: 0, reached_by: 'src/run.c:2'}]})
}
let reviews = 0
let archives = 0
const json = (data, status = 200) => new Response(JSON.stringify(data), {status})
globalThis.fetch = async (url, init = {}) => {
  const {hostname, pathname} = new URL(url)
  if (hostname === 'api.github.com') {
    if ((init.method ?? 'GET') !== 'GET') throw new Error('Shadow must not write')
    if (pathname.includes('/tarball/') && process.env.FAKE_GITHUB && archives++ < Number(process.env.FAKE_GITHUB_TIMES)) {
      return json({}, Number(process.env.FAKE_GITHUB))
    }
    if (pathname.endsWith('/files')) return json([file])
    if (pathname.endsWith('/pulls/7')) return json(pull)
    if (pathname.includes('/tarball/')) return new Response(tar)
    if (pathname.includes('/compare/')) return json({merge_base_commit: {sha: base}})
    if (pathname.includes('/git/trees/')) return json({tree: []})
    return json({}, 404)
  }
  if (process.env.FAKE_STATUS && (!process.env.FAKE_HOST || hostname === process.env.FAKE_HOST)) return json({error: 'secret provider text'}, Number(process.env.FAKE_STATUS))
  const name = JSON.parse(init.body).tools.map(tool => tool.function.name).find(tool => answers[tool])
  const input = answers[name](name === 'submit_review' && reviews++)
  return json({choices: [{finish_reason: 'tool_calls', message: {content: null, tool_calls: [
    {id: 'c', type: 'function', function: {name, arguments: JSON.stringify(input)}}]}}], usage: {prompt_tokens: 5, completion_tokens: 2}})
}

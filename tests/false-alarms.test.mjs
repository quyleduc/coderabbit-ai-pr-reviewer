// Reduced from real false alarms in trials on this repository. No model runs
// here: the tests check that the fact which refutes the claim reaches the
// verifier, whatever model it is.
import test from 'node:test'
import assert from 'node:assert/strict'
import {callFacts} from '../src/deep-context.ts'
import {runDeepReview} from '../src/deep-review.ts'

const commenter = `export class Commenter {
  private async publishedBotCommentBodies(
    pullNumber: number
  ): Promise<string[]> {
    return load(async page => {
      const response = await octokit.pulls.listReviewComments({page})
      return response.data
    })
  }

  async listReviewComments(target: number) {
    try {
      return await fetchAll(target)
    } catch (e) {
      throw e
    }
  }

  async getCommentsAtRange(target: number) {
    return this.listReviewComments(target)
  }

  async findCommentWithTag(tag: string, target: number) {
    const comments = await this.listComments(target)
    return comments.find(item => item.body.includes(tag))
  }
}
`
const repo = files => ({files: new Map(Object.entries(files)), omitted: new Set()})

test('PR 28: an invented call is refuted by the list of real uses', () => {
  const facts = callFacts(repo({'src/commenter.ts': commenter}), [
    'listReviewComments now throws. Callers like publishedBotCommentBodies and findCommentWithTag do not catch it.'
  ])
  assert.match(facts, /src\/commenter\.ts:20 in getCommentsAtRange: return this\.listReviewComments\(target\)/)
  // The call on the GitHub client is shown as it is, under its real function.
  assert.match(facts, /:6 in publishedBotCommentBodies: const response = await octokit\.pulls\.listReviewComments/)
  assert.match(facts, /Neither function mentions the other: .*listReviewComments \/ findCommentWithTag/)
  assert.doesNotMatch(facts, /publishedBotCommentBodies \/ listReviewComments/)
})

test('a signature over several lines does not hide a real call', () => {
  const facts = callFacts(repo({'src/dedup.ts': `export function publicationFingerprint(
  candidate: Finding
): string {
  return hash(candidate)
}

export function planReviewPublication(
  candidates: readonly Finding[],
  existing: readonly string[]
): Plan {
  return candidates.map(item => ({
    ...item,
    marker: publicationFingerprint(item)
  }))
}
`}), ['planReviewPublication calls publicationFingerprint on raw text'])
  assert.match(facts, /:13 in planReviewPublication: marker: publicationFingerprint/)
  assert.doesNotMatch(facts, /Neither function/)
})

test('PR 33: the place that formats the text first is listed', () => {
  const facts = callFacts(repo({
    'src/commenter.ts': `export function formatReviewCommentBody(message: string): string {
  return GREETING + message
}
export class Commenter {
  async bufferReviewComment(path: string, message: string) {
    this.buffer.push({path, message: formatReviewCommentBody(message)})
  }
  async submitReview() {
    return planReviewPublication(this.buffer)
  }
}
`,
    'src/dedup.ts': `import {
  formatReviewCommentBody
} from './commenter'
export function planReviewPublication(items: Item[]) {
  return items
}
`}), ['planReviewPublication gets messages without formatReviewCommentBody'])
  assert.match(facts, /in bufferReviewComment: this\.buffer\.push\(.*formatReviewCommentBody/)
  assert.match(facts, /in submitReview: return planReviewPublication\(this\.buffer\)/)
  assert.doesNotMatch(facts, /dedup\.ts:2/, 'an import is no use')
})

test('nothing is claimed about names that text cannot tell apart', () => {
  const two = repo({
    'a.py': 'def load_config(path):\n    return path\n',
    'b.py': 'def load_config(url):\n    return url\n'
  })
  assert.equal(callFacts(two, ['load_config fails']), '')
  const shadowed = repo({'a.ts': 'const baseUrl = (raw: string) => raw\nfunction go(baseUrl: string) {\n  return baseUrl\n}\n'})
  assert.equal(callFacts(shadowed, ['baseUrl is wrong']), '')
  assert.equal(callFacts(two, ['the file could not be read, retry']), '')
})

test('C and Python functions are recognised, tests are left out', () => {
  const c = callFacts(repo({
    'src/a.c': 'int read_sensor(int id)\n{\n  return bus_read(id);\n}\n\nvoid poll_all(void)\n{\n  read_sensor(1);\n}\n',
    'tests/test_a.c': 'void test_it(void)\n{\n  read_sensor(9);\n}\n'
  }), ['poll_all ignores read_sensor'])
  assert.match(c, /src\/a\.c:8 in poll_all: read_sensor\(1\);/)
  assert.doesNotMatch(c, /tests\/|Neither/)
  const py = callFacts(repo({'a.py': 'def read_all(x):\n    return x\n\ndef unused_one():\n    pass\n'}), ['unused_one breaks read_all'])
  assert.match(py, /unused_one \(a\.py:4\) is not used outside tests/)
})

test('the verifier prompt carries the facts, and an unchecked finding a one-line form', async () => {
  const lines = commenter.split('\n')
  const prompts = []
  const logs = []
  const usage = {input: 0, cachedInput: 0, output: 0}
  const result = await runDeepReview({
    title: 't', description: 'd', unreviewable: [], guidelines: '', language: 'en-US', maxContextTokens: 100000, passes: 1,
    files: [{path: 'src/commenter.ts', patch: `@@ -0,0 +1,${lines.length} @@\n${lines.map(line => '+' + line).join('\n')}`}],
    log: line => logs.push(line),
    repo: repo({'src/commenter.ts': commenter}), readBaseFile: async () => null,
    createSession: (system, tools) => {
      const reviewer = tools.some(tool => tool.name === 'submit_review')
      return {
        addUser: text => { if (!reviewer) prompts.push(text) }, addToolResults: () => {},
        next: async () => {
          if (!reviewer) throw new Error('LLM HTTP 503')
          return {stop: 'tools', usage, calls: [{id: '1', name: 'submit_review', input: {
            checks: Array.from({length: 12}, () => ({at: 'a:1', risk: 'r', result: 'ok'})), summary: 's',
            findings: [{path: 'src/commenter.ts', line: 15, evidence: '      throw e', severity: 'high', rule_id: 'ERROR_HANDLING',
              problem: '`findCommentWithTag` calls listReviewComments without a catch. cc @someone', trigger: 'an API error', impact: 'a crash', support: []}]
          }}]}
        }
      }
    }
  })
  assert.match(prompts[0] ?? logs.join(), /## Uses of the functions named[^]*Neither function mentions the other: /)
  const [found] = result.findings
  assert.equal(found.verified, false)
  assert.match(found.brief, /^src\/commenter\.ts:15: findCommentWithTag calls listReviewComments/)
  assert.doesNotMatch(found.brief, /@someone|`/)
})

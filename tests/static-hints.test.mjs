// Reduced from real defects that model reviews of this repository missed.
import test from 'node:test'
import assert from 'node:assert/strict'
import {inheritedLookups, textCleaners} from '../src/deep-context.ts'
import {runDeepReview} from '../src/deep-review.ts'

const repo = files => ({files: new Map(Object.entries(files)), omitted: new Set()})
const every = text => new Set(text.split('\n').map((_, index) => index + 1))
const lookups = (text, path = 'src/a.ts', added = every(text)) =>
  inheritedLookups(repo({[path]: text}), new Map([[path, added]]))
const cleaners = (text, path = 'src/a.ts', added = every(text)) =>
  textCleaners(repo({[path]: text}), new Map([[path, added]]))

const aliases = `const ruleAliases: Readonly<Record<string, RuleId>> = {
  NULL_POINTER: 'NULL_DEREF'
}

export function canonicalizeRuleId(value: string): RuleId {
  return ruleAliases[value] ?? 'NON_CANONICAL'
}
`
const sanitize = `function sanitizeFindingMessage(raw: string): string {
  return raw
    .trim()
    .replace(
      /!?\\[([^\\]]*)\\]\\([^)]*\\)/gi,
      '$1'
    )
    .replace(/<\\/?[a-zA-Z][^>]*>/g, '')
}
`

test('PR 20: a table lookup that also finds inherited names is pointed out', () => {
  assert.deepEqual(lookups(aliases), [
    "src/a.ts:6: return ruleAliases[value] ?? 'NON_CANONICAL'  [ruleAliases is a plain object, line 1]"
  ])
  assert.deepEqual(lookups(aliases, 'src/a.ts', new Set([2])), [], 'only lines the PR adds')
  assert.deepEqual(lookups(aliases, 'tests/a.test.ts'), [])
})

test('guarded, closed or written tables are left alone', () => {
  const guarded = aliases.replace('  return', '  if (!Object.hasOwn(ruleAliases, value)) return X\n  return')
  assert.deepEqual(lookups(guarded), [])
  const old = aliases.replace('  return', '  if (!Object.prototype.hasOwnProperty.call(ruleAliases, value)) return X\n  return')
  assert.deepEqual(lookups(old), [])
  assert.deepEqual(lookups(aliases.replace('Record<string,', 'Record<Kind,')), [], 'the compiler checks the key')
  assert.deepEqual(lookups("const totals = {a: 1}\nfunction f(k) {\n  totals[k] = 2\n  totals[k] += 1\n  return totals['a']\n}\n", 'src/a.js'), [])
  assert.deepEqual(lookups('const totals = {a: 1}\nfunction f() {\n  for (const k of Object.keys(totals)) {\n    use(totals[k])\n  }\n}\n', 'src/a.js'), [])
  assert.equal(lookups('const totals = {a: 1}\nfunction f(k) {\n  return k in totals\n}\n', 'src/a.js').length, 1)
})

test('PR 28: a cleaner that deletes valid text is pointed out with each pattern', () => {
  const [hint, ...more] = cleaners(sanitize)
  assert.equal(more.length, 0)
  assert.match(hint, /^sanitizeFindingMessage \(src\/a\.ts:1\)\n {2}src\/a\.ts:4: .*\n {2}src\/a\.ts:8: /)
  assert.deepEqual(cleaners(sanitize, 'src/a.ts', new Set([1, 2])), [], 'only patterns the PR adds')
  assert.match(cleaners("def strip_tags(text):\n    return re.sub(r'<[^>]+>', '', text)\n", 'a.py')[0], /strip_tags \(a\.py:1\)/)
})

test('other replacements are not cleaners', () => {
  assert.deepEqual(cleaners("function cleanPath(raw: string): string {\n  return raw.replace(/\\\\/g, '/')\n}\n"), [])
  assert.deepEqual(cleaners("function title(raw: string): string {\n  return raw.replace(/x/g, '')\n}\n"), [])
})

test('long hostile lines do not slow the search down', () => {
  const text = `const t = {\n}\nfunction cleanAll(raw) {\n${"  raw.replace(/(((\\'".repeat(24)}\n${'  return raw.replace(((((('.repeat(19)}\n${'x in '.repeat(98)}\n}\n`.repeat(40)
  const start = Date.now()
  lookups(text, 'src/a.js')
  cleaners(text, 'src/a.js')
  assert.ok(Date.now() - start < 3000)
})

test('both questions reach the reviewer, and the failure pass does not repeat them', async () => {
  const text = aliases + sanitize
  const prompts = []
  const patch = `@@ -0,0 +1,${text.trimEnd().split('\n').length} @@\n${text.trimEnd().split('\n').map(line => '+' + line).join('\n')}`
  await runDeepReview({
    title: 't', description: 'd', unreviewable: [], guidelines: '', language: 'en-US', maxContextTokens: 100000, passes: 2,
    files: [{path: 'src/a.ts', patch}], repo: repo({'src/a.ts': text}), readBaseFile: async () => null,
    createSession: () => ({
      addUser: value => prompts.push(value), addToolResults: () => {},
      next: async () => ({stop: 'tools', usage: {input: 0, cachedInput: 0, output: 0}, calls: [{id: '1', name: 'submit_review', input: {
        checks: Array.from({length: 12}, () => ({at: 'a:1', risk: 'r', result: 'ok'})), summary: 's', findings: []}}]})
    })
  })
  const [first, second] = prompts
  assert.match(first, /## Table lookups with a computed key[^]*src\/a\.ts:6[^]*## Functions that delete text by pattern[^]*sanitizeFindingMessage/)
  assert.doesNotMatch(second, /## Table lookups|## Functions that delete/)
})

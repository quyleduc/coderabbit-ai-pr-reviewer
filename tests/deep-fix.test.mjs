import test from 'node:test'
import assert from 'node:assert/strict'
import {parseFix, renderFix} from '../src/deep-fix.ts'

const content = 'int f(int *p) {\n    int v = *p;\n    if (v) {\n        g(v);\n    }\n    return v;\n}\n'
const added = new Map([[2, 'int v = *p;'], [3, 'if (v) {'], [4, 'g(v);']])
const parse = (start_line, end_line, code, anchor = 2, text = content) => parseFix({start_line, end_line, code}, anchor, added, text)

test('a complete replacement is accepted and gets its lost indentation back', () => {
  assert.deepEqual(parse(2, 2, 'if (!p)\n    return 0;\n\nint v = *p;\n'),
    {startLine: 2, endLine: 2, code: '    if (!p)\n        return 0;\n\n    int v = *p;'})
  assert.equal(parse(2, 2, '    int v = p ? *p : 0;').code, '    int v = p ? *p : 0;')
})

test('doubtful replacements are refused', () => {
  const good = '    int v = p ? *p : 0;'
  const cases = {
    'line not added': [1, 2, good], 'misses the anchor': [3, 4, good], 'reversed': [3, 2, good],
    'not numbers': ['a', 2, good], 'fraction': [1.5, 2, good], 'unchanged': [2, 2, 'int  v = *p;'],
    'empty': [2, 2, ' \n'], 'cut off': [2, 2, '    if (!p) {'], 'bidi': [2, 2, `${good} // \u202e`],
    'zero width': [2, 2, `${good}\u200b`], 'marker': [2, 2, `${good} // coderabbit:deep-finding-v1:x`],
    'too long': [2, 2, good.repeat(200)], 'too many lines': [2, 2, `${good}\n`.repeat(25)], 'no text': [2, 2, undefined]
  }
  for (const [name, args] of Object.entries(cases)) assert.equal(parse(...args), null, name)
  for (const raw of [undefined, null, 'x', []]) assert.equal(parseFix(raw, 2, added, content), null)
  assert.equal(parse(2, 2, good, 2, content.replace(/\n/g, '\r\n')), null)
})

test('code cannot close the suggestion block', () => {
  assert.equal(renderFix({startLine: 1, endLine: 1, code: 'a\n```\n@x'}), '````suggestion\na\n```\n@x\n````')
  assert.equal(renderFix({startLine: 1, endLine: 1, code: 'a'}), '```suggestion\na\n```')
})

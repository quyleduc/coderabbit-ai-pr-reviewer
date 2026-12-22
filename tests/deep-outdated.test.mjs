import test from 'node:test'
import assert from 'node:assert/strict'
import {deepMarker, findOutdated, outdatedBody, OUTDATED_MARKER} from '../src/deep-outdated.ts'

const body = (path, line, rule = 'NULL_DEREF') => `Proofline\n\n**HIGH / ${rule}**\n\nBad.\n\n${deepMarker(path, rule, line)}\n\n<!-- tag -->`
const comment = (id, extra = {}) => ({id, path: 'a.c', body: body('a.c', 'x = *p;'), user: {login: 'bot'}, ...extra})
const state = (files, extra = {}) => ({
  botLogin: 'bot', repo: {files: new Map(Object.entries(files)), omitted: new Set()},
  changedPaths: Object.keys(files), reviewedFiles: Object.keys(files), findings: [], minor: [], ...extra
})
const ids = (comments, current) => findOutdated(comments, current).map(item => item.id)
const fixed = {'a.c': 'if (p) x = *p;\n'}

test('a comment is outdated only once its line is gone and the file was reviewed again', () => {
  assert.deepEqual(ids([comment(1)], state(fixed)), [1])
  assert.deepEqual(ids([comment(1)], state({'a.c': '\n\t x  =  *p;\n'})), [], 'moved and reindented')
  assert.deepEqual(ids([comment(1)], state(fixed, {reviewedFiles: []})), [])
  assert.deepEqual(ids([comment(1)], state(fixed, {repo: {files: new Map(), omitted: new Set(['a.c'])}})), [])
})

test('the same rule reported again in that file keeps the comment', () => {
  const again = message => state(fixed, {findings: [{path: 'a.c', message}]})
  assert.deepEqual(ids([comment(1)], again('**MEDIUM / NULL_DEREF**\n\nStill bad.')), [])
  assert.deepEqual(ids([comment(1)], again('**MEDIUM / LOGIC_ERROR**\n\nOther.')), [1])
  assert.deepEqual(ids([comment(1)], state(fixed, {minor: ['a.c:9: small']})), [])
})

test('people, replies, other authors and retired comments are left alone', () => {
  const reply = {id: 2, path: 'a.c', body: 'No, see above', user: {login: 'dev'}, in_reply_to_id: 1}
  assert.deepEqual(ids([comment(1), reply], state(fixed)), [])
  assert.deepEqual(ids([comment(1, {user: {login: 'dev'}})], state(fixed)), [])
  assert.deepEqual(ids([comment(1, {body: '**HIGH / NULL_DEREF**\n\nfast mode'})], state(fixed)), [])
  assert.deepEqual(ids([comment(1, {body: outdatedBody(comment(1).body, 'f'.repeat(40))})], state(fixed)), [])
})

test('a removed file retires its comment, a renamed one does not', () => {
  assert.deepEqual(ids([comment(1)], state({'b.c': 'int y;\n'})), [1])
  assert.deepEqual(ids([comment(1)], state({'b.c': 'x = *p;\n'})), [])
})

test('the note keeps the original text', () => {
  const text = outdatedBody(comment(1).body, 'abcdef0123'.repeat(4))
  assert.match(text, /^> \*\*Outdated:\*\*.*abcdef0,/)
  assert.ok(text.includes(comment(1).body) && text.endsWith(OUTDATED_MARKER))
})

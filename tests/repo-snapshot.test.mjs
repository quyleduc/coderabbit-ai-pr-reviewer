import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {gzipSync} from 'node:zlib'
import {grep, listFiles, parseRepoArchive, renderLines, normalizeRepoPath} from '../src/repo-snapshot.ts'

function archive(format) {
  const root = mkdtempSync(join(tmpdir(), 'snap-'))
  try {
    const top = join(root, 'owner-repo-abc')
    const deep = `src/${'nested-directory-name/'.repeat(8)}`
    mkdirSync(join(top, deep), {recursive: true})
    writeFileSync(join(top, 'src/a.c'), 'int count;\nint recount;\nuse(count);\n')
    writeFileSync(join(top, deep, 'long.c'), 'long path\n')
    writeFileSync(join(top, 'src/stray.c'), `${'int x;\n'.repeat(200)}s[0] = '\0';\n`)
    writeFileSync(join(top, 'blob.bin'), Buffer.from([1, 0, 2]))
    symlinkSync('/etc/passwd', join(top, 'link'))
    return execFileSync('tar', [`--format=${format}`, '-czf', '-', '-C', root, 'owner-repo-abc'])
  } finally {
    rmSync(root, {recursive: true})
  }
}

for (const format of ['pax', 'gnu']) {
  test(`reads a ${format} archive without links or binaries`, () => {
    const repo = parseRepoArchive(archive(format))
    assert.equal(repo.files.size, 3)
    assert.match(repo.files.get('src/stray.c'), /s\[0\] = '␀';/)
    assert.ok([...repo.files.keys()].some(path => path.endsWith('/long.c') && path.startsWith('src/')))
    assert.ok(repo.omitted.has('blob.bin'))
    assert.equal(repo.files.has('link'), false)
  })
}

test('truncated archives fail instead of hiding files', () => {
  const header = Buffer.alloc(512)
  header.write('r/a.c'); header.write('00000010000', 124); header[156] = 48
  assert.throws(() => parseRepoArchive(gzipSync(header)), /truncated/)
})

test('grep is literal, supports whole words and path scope', () => {
  const repo = {files: new Map([['src/a.c', 'int count;\nint recount;\n'], ['srcx/b.c', 'count\n']]), omitted: new Set()}
  assert.equal(grep(repo, 'count', 'src').split('\n').length, 2)
  assert.equal(grep(repo, 'count', 'src', true), 'src/a.c:1: int count;')
  assert.equal(grep(repo, 'c.unt'), 'No matches.')
})

test('reads and listings are bounded and say how to continue', () => {
  const out = renderLines(Array.from({length: 1000}, (_, i) => `l${i + 1}`).join('\n'), 10)
  assert.match(out, /^10: l10\n/)
  assert.match(out, /lines 10-409 of 1000; read on from 410/)
  const files = new Map(Array.from({length: 400}, (_, i) => [`src/m${i % 4}/f${i}.c`, 'x']))
  assert.match(listFiles({files, omitted: new Set()}, 'src'), /src\/m0\/ \(100 files\)/)
})

test('root spellings work, unknown paths fail and unsearchable files are disclosed', () => {
  const repo = {files: new Map([['src/a.c', 'init(ctx);\np->timeout = 1;\n']]), omitted: new Set(['src/huge.c'])}
  assert.match(grep(repo, 'init', '.'), /src\/a\.c:1/)
  assert.match(listFiles(repo, './'), /src\/a\.c/)
  assert.match(grep(repo, 'absent'), /No matches\.\n\[not searchable .*src\/huge\.c\]/)
  assert.throws(() => grep(repo, 'init', 'scr'), /No such file or directory/)
  assert.match(grep(repo, 'init(', '', true), /a\.c:1/)
  assert.match(grep(repo, '->timeout', '', true), /a\.c:2/)
})

test('a path cannot climb out of the repository', () => {
  assert.equal(normalizeRepoPath('../../../../user/repos'), 'user/repos')
  assert.equal(normalizeRepoPath('./a/../b.c'), 'a/b.c')
})

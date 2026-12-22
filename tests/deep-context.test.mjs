import test from 'node:test'
import assert from 'node:assert/strict'
import {enclosingBlock, findSymbol, hasCaller, parsePatch, relatedCode, renderChangedFile, ShownCode, inconsistentHandling, ignoredFailures, unhandledStates, fieldOrigins} from '../src/deep-context.ts'

const snapshot = entries => ({files: new Map(Object.entries(entries)), omitted: new Set()})
const filler = Array.from({length: 150}, (_, i) => `int unused_${i};`).join('\n')

test('a patch is rendered as one numbered listing with its whole function', () => {
  const body = `${filler}\n\n/* Must hold the lock. */\nint take(int *q, int n)\n{\n  int a = 0;\n  int b = 1;\n  int c = 2;\n  int d = 3;\n  int e = 4;\n  return q[n];\n}\n\nint other(void)\n{\n  return 0;\n}\n`
  const at = body.split('\n').indexOf('  return q[n];') + 1
  const patch = `@@ -${at},1 +${at},1 @@\n-  return n > 0 ? q[n - 1] : 0;\n+  return q[n];`
  const shown = new ShownCode()
  const out = renderChangedFile({path: 'q.c', patch}, snapshot({'q.c': body}), shown, 10000)
  assert.match(out, /Must hold the lock/)
  assert.match(out, new RegExp(`-     {3}return n > 0 \\? q\\[n - 1\\] : 0;\n\\+${at}: {3}return q\\[n\\];`))
  assert.doesNotMatch(out, /unused_100|int other/)
  assert.equal(shown.has('q.c', at - 5), true)
  assert.equal(shown.has('q.c', 10), false)
  // Without spare budget only the hunk is shown.
  assert.doesNotMatch(renderChangedFile({path: 'q.c', patch}, snapshot({'q.c': body}), new ShownCode(), 0), /lock/)
})

test('deletions, new files and mismatched snapshots keep every changed line', () => {
  const parsed = parsePatch('@@ -3,2 +2,0 @@\n-gone();\n-also();\n\\ No newline at end of file')
  assert.deepEqual([...parsed.removed], [[3, ['gone();', 'also();']]])
  const repo = snapshot({'a.py': 'x = 1\ny = 2\n'})
  const out = renderChangedFile({path: 'a.py', patch: '@@ -3,2 +2,0 @@\n-gone()\n-also()'}, repo, new ShownCode(), 1000)
  assert.match(out, / 2: y = 2\n- {5}gone\(\)\n- {5}also\(\)$/)
  const patch = '@@ -0,0 +1,9 @@\n' + '+z\n'.repeat(9)
  assert.equal(renderChangedFile({path: 'a.py', patch}, repo, new ShownCode(), 1000), patch)
})

test('Python blocks follow indentation and stay inside the size limit', () => {
  const method = ['    def small(self):', '        a = 1', '', '        return a']
  const lines = ['class Big:', ...Array.from({length: 200}, (_, i) => `    x${i} = ${i}`), ...method, '    y = 1']
  assert.deepEqual(enclosingBlock(lines, 205).to, 205)
  const {from, to} = enclosingBlock(lines, 205)
  assert.ok(from <= 202 && to - from < 120)
})

test('callers and definitions are collected once, without unrelated namesakes', () => {
  const repo = snapshot({
    'src/store.py': 'def read(key):\n    return lookup(key)\n',
    'src/db.py': 'def lookup(key):\n    return None\n',
    'src/app.py': 'from store import read\nvalue = read("a").strip()\n',
    'src/serial.py': 'port.read()\n',
    'src/db.cpp': 'int lookup(int key) {\n  return 1;\n}\n'
  })
  const shown = new ShownCode()
  shown.add('src/store.py', {from: 1, to: 2})
  const focus = [{path: 'src/store.py', lines: [2]}]
  const out = relatedCode(repo, focus, shown, 10000)
  assert.match(out, /src\/app\.py \(uses read\)[^]*read\("a"\)\.strip/)
  assert.match(out, /src\/db\.py \(definition of lookup\)[^]*return None/)
  assert.doesNotMatch(out, /serial|db\.cpp/)
  assert.equal(relatedCode(repo, focus, shown, 10000), '')
})

test('C callers are found across files and calls are not taken for declarations', () => {
  const repo = snapshot({
    'ring.c': 'int last(const int *b, int n) {\n    return b[n - 1];\n}\n',
    'ring.h': '/* n > 0 */\nint last(const int *b, int n);\n',
    'app.c': 'int get(void) {\n    copy(dst, src);\n    return last(buf, 0);\n}\n'
  })
  const shown = new ShownCode()
  shown.add('ring.c', {from: 1, to: 3})
  assert.match(relatedCode(repo, [{path: 'ring.c', lines: [2]}], shown, 10000), /return last\(buf, 0\)/)
  const symbol = findSymbol(repo, 'last', new ShownCode())
  assert.match(symbol, /definition at ring\.c:1/)
  assert.match(symbol, /declaration at ring\.h:2[^]*n > 0/)
  assert.match(symbol, /1 uses:\napp\.c:3/)
  assert.doesNotMatch(findSymbol(repo, 'copy', new ShownCode()), /declaration/)
  assert.match(findSymbol(repo, 'last', shown), /already shown above/)
  assert.throws(() => findSymbol(repo, 'a b', shown), /one identifier/)
})

test('callers are judged only when a text search can tell', () => {
  const repo = snapshot({
    'a.py': 'def used():\n    return 1\n\ndef unused():\n    return used()\n\n@app.get("/")\ndef route():\n    return 2\n\ndef main():\n    return 3\n',
    'tests/test_a.py': 'unused()\n'
  })
  assert.equal(hasCaller(repo, 'a.py', 2), true)
  assert.equal(hasCaller(repo, 'a.py', 5), false)
  assert.equal(hasCaller(repo, 'a.py', 9), undefined)
  assert.equal(hasCaller(repo, 'a.py', 12), undefined)
})

test('an operation guarded in one place and bare in another is reported with its path', () => {
  // An interface stub with the same name must not hide the real operation.
  const py = ['class S:', '    def _send(self, d):', '        self.tp.write(d)', '', '    def hello(self):', '        self._send(b"")', '',
    '    def step(self):', '        name = str(1).strip()', '        try:', '            self.tp = self.open()', '        except Exception:', '            self.offline()', '            return',
    '        self.hello()', '        self.count()', '        try:', '            self.tp.write(b"x")', '        except OSError:', '            self.offline()', '',
    '    def plain(self):', '        self.hello()', '', 'class T:', '    def write(self, d): ...']
  const ts = ['export function load() {', '  parse(a)', '  try {', '    parse(b)', '  } catch (e) {', '    report(e)', '  }', '}']
  const repo = snapshot({'s.py': py.join('\n'), 'b.ts': ts.join('\n')})
  const shown = new ShownCode()
  shown.add('s.py', {from: 1, to: py.length})
  shown.add('b.ts', {from: 1, to: ts.length})
  const hints = inconsistentHandling(repo, shown)
  assert.equal(hints.length, 2)
  assert.match(hints[0], /^s\.py:15: self\.hello\(\) {2}\[hello -> _send -> write is bare here, but write is inside try at line 18\]$/)
  assert.match(hints[1], /^b\.ts:2: parse\(a\) /)
  assert.deepEqual(inconsistentHandling(repo, new ShownCode()), [])
})

test('calls that drop a false result are listed with the failing line', () => {
  const cpp = ['bool Grid::digit(int d) {', '  if (d > 9) return false;', '  return true;', '}', 'bool Grid::ready() { return true; }', 'void draw() {',
    '  g.digit(p / 10); g->digit(p % 10);', '  if (g.digit(1)) go();', '  bool ok = digit(2);', '  ready();', '}']
  const py = ['def save(x) -> bool:', '    return False', '', 'def run():', '    self.save(1)', '    return save(2)']
  const repo = snapshot({'g.cpp': cpp.join('\n'), 'a.py': py.join('\n')})
  const shown = new ShownCode()
  shown.add('g.cpp', {from: 1, to: cpp.length})
  shown.add('a.py', {from: 1, to: py.length})
  assert.deepEqual(ignoredFailures(repo, shown), [
    'digit() fails at g.cpp:2: if (d > 9) return false;\n  g.cpp:7: g.digit(p / 10); g->digit(p % 10);',
    'save() fails at a.py:2: return False\n  a.py:5: self.save(1)'
  ])
  assert.deepEqual(ignoredFailures(repo, new ShownCode()), [])
})

test('tests of only the good state are listed, code that tells states apart is not', () => {
  const h = 'enum class Link : int {\n  Up, Idle,  // fine\n  Offline\n};\nenum class Color { Red, Green, Blue };'
  const c = 'int shown(const D& d) {\n  return d.link == Link::Up ? d.count : 0;\n}\nint told(const D& d) {\n  if (d.link == Link::Offline) return -1;\n  return d.link == Link::Up ? d.count : 0;\n}\nvoid given(const D& d) {\n  if (d.link != Link::Up) say(text(d.link, 1));\n}\nbool red(Color k) {\n  return k == Color::Red;\n}'
  const py = 'class Mode(str, Enum):\n    OK = "ok"\n    BUSY = "busy"\n    FAILED = "failed"\n\ndef total(x):\n    return x.n if x.mode is Mode.OK else 0'
  const repo = snapshot({'a.h': h, 'a.cpp': c, 'm.py': py, 'link.py': 'class Link(Enum):\n    UP = 1\n    IDLE = 2\n    OFFLINE = 3'})
  const shown = new ShownCode()
  for (const [path, text] of [['a.cpp', c], ['m.py', py]]) shown.add(path, {from: 1, to: text.split('\n').length})
  assert.deepEqual(unhandledStates(repo, shown), [
    'Link {Up, Idle, Offline}\n  a.cpp:2: return d.link == Link::Up ? d.count : 0;',
    'Mode {OK, BUSY, FAILED}\n  m.py:7: return x.n if x.mode is Mode.OK else 0'
  ])
  assert.deepEqual(unhandledStates(repo, new ShownCode()), [])
})

test('a field is followed back to the check at the entrance', () => {
  const repo = snapshot({
    'view.cpp': 'int left(const D& d) {\n  const char* r = d.resetAt;\n  return r[0] - 48;\n}',
    'map.cpp': 'void fill(D& d, const S& s) {\n  copy(d.resetAt, s.resetsAt);\n}',
    'in.cpp': 'bool read(J o, S& s) {\n  return text(o, "resetsAt", 5, s.resetsAt, true);\n}',
    'tests/in.cpp': 'copy(d.resetAt, "x");'
  })
  assert.deepEqual(fieldOrigins(repo, [{path: 'view.cpp', line: 3}]).map(at => `${at.path}:${at.line}`), ['map.cpp:2', 'in.cpp:2'])
  assert.deepEqual(fieldOrigins(repo, [{path: 'gone.cpp', line: 3}]), [])
})

test('callers are found through a brace on its own line and a leading dereference', () => {
  const repo = snapshot({
    'a.c': 'static int parse(int x)\n{\n    return x / 0;\n}\n',
    'b.c': 'void go(int *out, int v)\n{\n    *out = parse(v);\n}\n',
    'c.c': 'static int lone(int x)\n{\n    return x;\n}\n/*\n * lone(1) is only a comment\n */\n'
  })
  assert.equal(hasCaller(repo, 'a.c', 3), true)
  assert.equal(hasCaller(repo, 'c.c', 3), false)
  assert.match(relatedCode(repo, [{path: 'a.c', lines: [3]}], new ShownCode(), 5000, new Set()), /\*out = parse\(v\)/)
})

test('huge one-line files do not slow the searches down', () => {
  const long = `x(${'a.field(b '.repeat(60000)}`
  const repo = snapshot({'big.js': long, 'a.js': 'function f(d) {\n  return d.field\n}'})
  const shown = new ShownCode()
  shown.add('big.js', {from: 1, to: 1})
  const started = Date.now()
  fieldOrigins(repo, [{path: 'a.js', line: 2}, {path: 'big.js', line: 1}])
  ignoredFailures(repo, shown)
  unhandledStates(repo, shown)
  inconsistentHandling(repo, shown)
  assert.ok(Date.now() - started < 1500)
})

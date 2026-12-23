import test from 'node:test'
import assert from 'node:assert/strict'
import {createAgentSession} from '../src/agent-llm.ts'
import {batchFiles, runDeepReview} from '../src/deep-review.ts'

const patch = '@@ -1,3 +1,3 @@\n int run(void) {\n-  return 1;\n+  return get_config()->timeout;\n }'
const files = new Map([
  ['src/run.c', 'int run(void) {\n  return get_config()->timeout;\n}\n'],
  ['src/config.c', 'struct cfg *get_config(void) {\n  return NULL;\n}\n']
])
const finding = {
  path: 'src/run.c', line: 2, evidence: 'return get_config()->timeout;', severity: 'high',
  rule_id: 'NULL_DEREF', problem: 'get_config can return NULL. cc @someone', trigger: 'run() before init',
  impact: 'Crash on dereference', support: [{path: 'src/config.c', line: 2, quote: 'return NULL;'}]
}
const checks = Array.from({length: 8}, (_, i) => ({at: `a:${i}`, risk: 'r', result: 'ok'}))
const review = (findings = [finding]) => ['submit_review', {checks, summary: 'Reads the timeout.', findings}]
const verdict = (value, id = 1) => ['submit_verdicts', {verdicts: [{id, verdict: value, reason: 'traced'}]}]

const wire = {
  'anthropic-messages': calls => ({
    stop_reason: calls.length ? 'tool_use' : 'end_turn',
    content: [{type: 'thinking', thinking: '', signature: 'sig'},
      ...calls.map(([name, input], i) => ({type: 'tool_use', id: `c${i}`, name, input}))],
    usage: {input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3}
  }),
  'openai-chat-completions': calls => ({
    choices: [{finish_reason: calls.length ? 'tool_calls' : 'stop', message: {role: 'assistant', content: null,
      reasoning_content: 'r', tool_calls: calls.map(([name, input], i) => ({id: `c${i}`, type: 'function',
        function: {name, arguments: typeof input === 'string' ? input : JSON.stringify(input)}}))}}],
    usage: {prompt_tokens: 15, prompt_tokens_details: {cached_tokens: 5}, completion_tokens: 3}
  }),
  'openai-responses': calls => ({
    status: 'completed', output: [{type: 'reasoning', id: 'r', encrypted_content: 'e'},
      ...calls.map(([name, input], i) => ({type: 'function_call', call_id: `c${i}`, name, arguments: JSON.stringify(input)}))],
    usage: {input_tokens: 15, input_tokens_details: {cached_tokens: 5}, output_tokens: 3}
  })
}

async function run(protocol, script, overrides = {}) {
  const requests = []
  // Scripted verdicts quote a real line unless a test sets proof itself.
  const [proofPath, proofText] = [...(overrides.repo?.files ?? files)][0] ?? ['', '']
  const proof = [{path: proofPath, line: 1, quote: proofText.split('\n')[0]}]
  const queue = script.map(step => !Array.isArray(step) ? step : step.map(([name, input]) =>
    [name, name === 'submit_verdicts' ? {verdicts: input.verdicts.map(item => ({proof, ...item}))} : input]))
  const fetcher = async (url, init) => {
    requests.push({url, headers: init.headers, body: JSON.parse(init.body)})
    const step = queue.shift()
    if (step === undefined) throw new Error('script exhausted')
    if (typeof step === 'number') return {ok: false, status: step, json: async () => ({})}
    return {ok: true, status: 200, json: async () => step.raw ?? wire[protocol](step)}
  }
  const result = await runDeepReview({
    title: 't', description: 'd', files: [{path: 'src/run.c', patch}], unreviewable: [],
    repo: {files, omitted: new Set()}, readBaseFile: async () => null, guidelines: '', language: 'vi', maxContextTokens: 100000, passes: 1,
    createSession: (system, tools) => createAgentSession({
      connection: {apiKey: 'k', apiBaseUrl: 'https://llm.example.com/v1', protocol},
      model: 'm1', system, tools, maxOutputTokens: 1000, retries: 0, fetcher, delay: async () => {}
    }), ...overrides
  })
  assert.equal(queue.length, 0, 'every scripted turn is used')
  return {result, requests}
}

for (const protocol of Object.keys(wire)) {
  test(`${protocol}: reads across files, then verifies and reports`, async () => {
    const {result, requests} = await run(protocol, [
      [['grep', {query: 'get_config'}], ['read_file', {path: 'src/config.c'}]],
      [review()],
      [verdict('confirmed')]
    ])
    assert.equal(result.findings.length, 1)
    assert.equal(result.findings[0].verified, true)
    assert.match(result.findings[0].message, /^\*\*MEDIUM \/ NULL_DEREF\*\*\n\n/)
    assert.match(result.findings[0].message, /`src\/config\.c:2`/)
    assert.doesNotMatch(result.findings[0].message, /@someone/)
    const {estimatedInput, ...usage} = result.usage
    assert.deepEqual(usage, {input: 45, cachedInput: 15, output: 9, requests: 3})
    assert.ok(estimatedInput > 300)

    const history = i => requests[i].body.messages ?? requests[i].body.input
    const second = history(1)
    const sent = JSON.stringify(second)
    // The definition is in the first prompt, so reading it again is free.
    assert.match(JSON.stringify(history(0)), /2: {3}return NULL;/)
    assert.match(sent, /src\/run\.c:2: return get_config/)
    assert.match(sent, /requested lines are already shown above/)
    assert.equal(sent.split('return NULL;').length, 2)
    // History is append-only and provider reasoning is replayed untouched.
    assert.deepEqual(second.slice(0, history(0).length), history(0))
    if (protocol === 'anthropic-messages') {
      assert.equal(second.length, 3)
      assert.deepEqual(second[1].content[0], {type: 'thinking', thinking: '', signature: 'sig'})
      assert.deepEqual(second[2].content.map(part => part.tool_use_id), ['c0', 'c1'])
      assert.ok(requests[0].url.endsWith('/messages'))
      assert.equal(requests[0].body.tool_choice, undefined)
    } else if (protocol === 'openai-responses') {
      assert.equal(second[1].encrypted_content, 'e')
      assert.deepEqual(second.slice(-2).map(m => [m.type, m.call_id]), [['function_call_output', 'c0'], ['function_call_output', 'c1']])
      assert.ok(requests[0].url.endsWith('/responses'))
      assert.equal(requests[0].body.store, false)
    } else {
      assert.equal(second.at(-3).reasoning_content, 'r')
      assert.deepEqual(second.slice(-2).map(m => m.tool_call_id), ['c0', 'c1'])
      assert.ok(requests[0].url.endsWith('/chat/completions'))
      assert.equal(requests[0].body.max_tokens, 1000)
    }
    // The verifier starts fresh, without the reviewer's reasoning.
    assert.doesNotMatch(JSON.stringify(history(2)), /tool_result|tool_calls|function_call/)
  })

  test(`${protocol}: rejected findings are not reported`, async () => {
    const {result} = await run(protocol, [[review()], [verdict('rejected')]])
    assert.equal(result.findings.length, 0)
    assert.equal(result.rejected, 1)
  })
}

const P = 'openai-chat-completions'

test('bad evidence is sent back, and valid findings survive repeated bad ones', async () => {
  const bad = {...finding, line: 1, evidence: 'return cfg->timeout;'}
  const {result, requests} = await run(P, [
    [review([finding, bad])], [review([finding, bad])], [review([finding, bad])], [verdict('confirmed')]
  ])
  assert.match(requests[1].body.messages.at(-1).content, /src\/run\.c:1 is not an added line/)
  assert.equal(result.findings.length, 1)
  assert.equal(result.invalid, 1)
})

test('invented supporting code is dropped and the verifier is told, without another turn', async () => {
  const fake = {...finding, support: [{path: 'src/config.c', line: 1, quote: 'return malloc(8);'}]}
  const {result, requests} = await run(P, [[review([fake])], [verdict('confirmed')]])
  assert.match(requests[1].body.messages[1].content, /Support: none \(1 more quoted lines do not exist/)
  assert.doesNotMatch(result.findings[0].message, /See also/)
})

test('a telling part of a line is a valid quote, a short one is not', async () => {
  const part = {...finding, evidence: 'get_config()->timeout'}
  const {result} = await run(P, [[review([part])], [verdict('confirmed')]])
  assert.equal(result.findings.length, 1)
  const short = await run(P, [[review([{...finding, evidence: 'return'}])], [review([])]])
  assert.match(short.requests[1].body.messages.at(-1).content, /evidence must equal/)
})

const cut = {
  'anthropic-messages': {stop_reason: 'max_tokens', content: [{type: 'text', text: 'CUT'}]},
  'openai-chat-completions': {choices: [{finish_reason: 'length', message: {content: 'CUT', tool_calls: [{id: 'x', function: {name: 'submit_review', arguments: '{"a'}}]}}]},
  'openai-responses': {status: 'incomplete', incomplete_details: {reason: 'max_output_tokens'}, output: [{type: 'message', content: 'CUT'}]}
}
for (const protocol of Object.keys(wire)) {
  test(`${protocol}: a cut-off reply is dropped and retried once`, async () => {
    const {result, requests} = await run(protocol, [{raw: cut[protocol]}, [review([])]])
    const sent = JSON.stringify(requests[1].body)
    assert.match(sent, /hit the output limit/)
    assert.doesNotMatch(sent, /CUT/)
    assert.deepEqual(result.incomplete, [])
    const twice = await run(protocol, [{raw: cut[protocol]}, {raw: cut[protocol]}])
    assert.deepEqual(twice.result.incomplete, ['src/run.c (output_limit)'])
  })
}

test('only the behavior pass must list several checks', async () => {
  const one = ['submit_review', {checks: checks.slice(0, 1), summary: 's', findings: []}]
  const {result, requests} = await run(P, [[review([])], [one]], {passes: 2})
  assert.deepEqual(result.incomplete, [])
  assert.match(requests[0].body.messages[1].content, /Trace at least 2/)
  assert.doesNotMatch(requests[1].body.messages[1].content, /Trace at least/)
})

test('verifier failure keeps the finding but labels it', async () => {
  const {result} = await run(P, [[review()], 500])
  assert.equal(result.findings[0].verified, false)
  assert.match(result.findings[0].message, /Not independently verified/)
})

test('a failed session is incomplete, never clean', async () => {
  const {result} = await run(P, [500])
  assert.deepEqual(result.reviewedFiles, [])
  assert.deepEqual(result.incomplete, ['src/run.c (model request failed)'])
})

test('malformed arguments, unknown tools and paths outside the repo are errors, not crashes', async () => {
  const {requests} = await run(P, [
    [['grep', '{oops'], ['shell', {cmd: 'id'}], ['read_file', {path: '../../etc/passwd'}]], [], [review([])]
  ])
  const replies = requests[1].body.messages.slice(-3).map(m => m.content)
  assert.match(replies[0], /valid JSON object/)
  assert.match(replies[1], /Unknown tool/)
  assert.match(replies[2], /No such file/)
  assert.match(requests[2].body.messages.at(-1).content, /submit_review/)
})

test('a model that never submits stops at the turn limit', async () => {
  const {result, requests} = await run(P, Array.from({length: 8}, () => [['list_files', {}]]))
  assert.equal(requests.length, 8)
  assert.match(JSON.stringify(requests[7].body.messages.slice(-2)), /Reading budget used up[^]*1 turns left/)
  assert.deepEqual(result.incomplete, ['src/run.c (turn_limit)'])
})

test('large PRs are split and overflow is disclosed', async () => {
  const many = Array.from({length: 8}, (_, i) => ({path: `f${i}.c`, patch: 'x'.repeat(90000)}))
  assert.equal(batchFiles(many).length, 8)
  const {result} = await run(P, Array.from({length: 6}, () => [review([])]), {files: many})
  assert.deepEqual(result.incomplete, ['f6.c (PR too large)', 'f7.c (PR too large)'])
})

test('valid findings survive when the correction round fails', async () => {
  const {result} = await run(P, [[review([finding, {...finding, line: 1, evidence: 'made_up();'}])], 500, [verdict('confirmed')]])
  assert.equal(result.findings.length, 1)
  assert.equal(result.invalid, 1)
  assert.deepEqual(result.incomplete, ['src/run.c (model request failed)'])
})

test('findings over the cap are disclosed as incomplete', async () => {
  const flood = Array.from({length: 51}, () => finding)
  const verdicts = ['submit_verdicts', {verdicts: Array.from({length: 50}, (_, i) => ({id: i + 1, verdict: 'rejected', reason: 'x'}))}]
  const {result} = await run(P, [[review(flood)], [review(flood)], [review(flood)], [verdicts]])
  assert.deepEqual(result.incomplete, ['src/run.c (too many findings)'])
})

test('reading stops before the context window is full', async () => {
  const big = {files: new Map([...files, ['big.c', 'x'.repeat(90) .concat('\n').repeat(400)]]), omitted: new Set()}
  const read = ['read_file', {path: 'big.c'}]
  const {requests} = await run(P, [[read, read, read], [review([])]], {repo: big, maxContextTokens: 12000})
  const replies = requests[1].body.messages.slice(-4).map(m => m.content)
  assert.match(replies[2], /Reading budget used up/)
  assert.match(replies[3], /Call submit_review now/)
})

test('renamed files are announced and read from their old path', async () => {
  const asked = []
  const {requests} = await run(P, [[['read_base_file', {path: 'src/run.c'}]], [review([])]], {
    files: [{path: 'src/run.c', patch, previousPath: 'src/old.c'}],
    readBaseFile: async path => { asked.push(path); return 'old\n' }
  })
  assert.deepEqual(asked, ['src/old.c'])
  assert.match(requests[0].body.messages[1].content, /src\/run\.c \(renamed from src\/old\.c\)/)
})

test('a clipped long line can still be quoted, and reworded generic findings share a marker', async () => {
  const long = `int table[] = {${'1, '.repeat(300)}};`
  const repo = {files: new Map([...files, ['t.c', long]]), omitted: new Set()}
  const make = problem => ({...finding, rule_id: 'MADE_UP', problem, support: [{path: 't.c', line: 1, quote: `${long.slice(0, 500)}…`}]})
  const one = await run(P, [[review([make('first wording')])], [verdict('confirmed')]], {repo})
  const two = await run(P, [[review([make('other words')])], [verdict('confirmed')]], {repo})
  assert.match(one.result.findings[0].message, /OTHER_DEFECT/)
  assert.ok(one.result.findings[0].message.includes(two.result.findings[0].marker))
})

test('rate limits honor Retry-After', async () => {
  const waits = []
  let calls = 0
  const session = createAgentSession({
    connection: {apiKey: 'k', apiBaseUrl: 'https://llm.example.com/v1', protocol: P}, model: 'm1', system: 's', tools: [],
    maxOutputTokens: 100, retries: 2, rateLimitDelayMs: 20000, delay: async ms => { waits.push(ms) },
    fetcher: async () => ++calls < 3
      ? {ok: false, status: 429, headers: {get: () => calls === 1 ? '50' : null}, json: async () => ({})}
      : {ok: true, status: 200, json: async () => wire[P]([])}
  })
  await session.next()
  assert.deepEqual(waits, [50000, 20000])
})

test('mistral: notes stay inside tool results, thinking is replayed and the cache key is stable', async () => {
  const bodies = []
  const chunks = [{type: 'thinking', thinking: [{type: 'text', text: 'hm'}]}, {type: 'text', text: 'ok'}]
  const session = createAgentSession({
    connection: {apiKey: 'k', apiBaseUrl: 'https://api.mistral.ai/v1', protocol: P}, model: 'mistral-large-latest',
    system: 's', tools: [], maxOutputTokens: 100, retries: 0,
    fetcher: async (url, init) => {
      bodies.push({url, ...JSON.parse(init.body)})
      return {ok: true, status: 200, json: async () => ({choices: [{finish_reason: 'tool_calls', message: {role: 'assistant',
        content: chunks, tool_calls: [{id: 'D681PevKs', function: {name: 'grep', arguments: '{"query":"x"}'}}]}}]})}
    }
  })
  session.addUser('u')
  const turn = await session.next()
  assert.deepEqual(turn.calls, [{id: 'D681PevKs', name: 'grep', input: {query: 'x'}}])
  session.addToolResults([{id: 'D681PevKs', content: 'hit', isError: false}], 'Submit now.')
  await session.next()
  assert.equal(bodies[1].url, 'https://api.mistral.ai/v1/chat/completions')
  assert.deepEqual(bodies[1].messages[2].content, chunks)
  assert.deepEqual(bodies[1].messages[3], {role: 'tool', name: 'grep', tool_call_id: 'D681PevKs', content: 'hit\n\n[Submit now.]'})
  assert.equal(bodies[1].messages.length, 4)
  assert.match(bodies[0].prompt_cache_key, /^[0-9a-f]{64}$/)
  assert.equal(bodies[0].prompt_cache_key, bodies[1].prompt_cache_key)
})

test('the verifier can lower a severity but not raise it, and the language is named', async () => {
  const judge = severity => ['submit_verdicts', {verdicts: [{id: 1, verdict: 'confirmed', severity, reason: 'x'}]}]
  const lowered = await run(P, [[review()], [judge('low')]])
  assert.deepEqual(lowered.result.findings, [])
  assert.match(lowered.result.minor[0], /^src\/run\.c:2: get_config can return NULL/)
  assert.doesNotMatch(lowered.result.minor[0], /@someone/)
  const medium = await run(P, [[review()], [judge('medium')]])
  assert.equal(medium.result.findings[0].severity, 'medium')
  assert.match(lowered.requests[0].body.messages[1].content, /in Vietnamese \(vi\), whatever language[^]*$/)
  const raised = await run(P, [[review([{...finding, severity: 'medium'}])], [judge('high')]])
  assert.equal(raised.result.findings[0].severity, 'medium')
})

test('two passes share a prompt prefix, merge findings and keep tests out of the failure pass', async () => {
  const other = {...finding, rule_id: 'RESOURCE_LEAK', problem: 'Second pass defect'}
  const testPatch = '@@ -0,0 +1 @@\n+only_in_test();'
  const both = ['submit_verdicts', {verdicts: [{id: 1, verdict: 'confirmed', confidence: 95}, {id: 2, verdict: 'confirmed', confidence: 40}]}]
  const {result, requests} = await run(P, [[review()], [review([finding, other])], [both]], {
    passes: 2, files: [{path: 'src/run.c', patch}, {path: 'tests/run_test.c', patch: testPatch}]
  })
  const [first, second, check] = requests.map(r => r.body.messages[1].content)
  assert.match(first, /only_in_test/)
  assert.doesNotMatch(second, /only_in_test/)
  assert.match(second, /outside this code misbehaves/)
  const shared = first.indexOf('## Changed tests')
  assert.ok(shared > 300 && second.startsWith(first.slice(0, shared)))
  assert.equal(requests[0].body.messages[0].content, requests[1].body.messages[0].content)
  assert.equal(check.match(/### Finding/g).length, 2)
  assert.equal(result.findings.length, 1)
  assert.equal(result.rejected, 1)
  assert.deepEqual(result.reviewedFiles, ['src/run.c', 'tests/run_test.c'])
})

test('a failed second pass keeps the first and is disclosed; documents need one pass', async () => {
  const {result} = await run(P, [[review()], 500, [verdict('confirmed')]], {passes: 2})
  assert.equal(result.findings.length, 1)
  assert.deepEqual(result.incomplete, ['src/run.c (failure pass: model request failed)'])
  const docs = await run(P, [[review([])]], {passes: 2, files: [{path: 'a.md', patch: '@@ -0,0 +1 @@\n+hi'}]})
  assert.deepEqual(docs.result.incomplete, [])
})

test('code without a caller cannot be rated high', async () => {
  const unused = await run(P, [[review()], [verdict('confirmed')]])
  assert.equal(unused.result.findings[0].severity, 'medium')
  assert.match(unused.result.findings[0].message, /No caller found/)
  const repo = {files: new Map([...files, ['src/app.c', 'int go(void) {\n  return run();\n}\n']]), omitted: new Set()}
  const used = await run(P, [[review()], [verdict('confirmed')]], {repo})
  assert.equal(used.result.findings[0].severity, 'high')
})

test('a submission without traced checks is sent back once', async () => {
  const lazy = ['submit_review', {summary: 's', findings: []}]
  const {result, requests} = await run(P, [[lazy], [lazy]])
  assert.match(JSON.stringify(requests[1].body.messages.at(-1)), /Only 0 checks/)
  assert.deepEqual(result.incomplete, [])
  const good = await run(P, [[review([])]])
  assert.equal(good.result.checks.length, 8)
})

test('a unique quote with a wrong line number is repaired without another turn', async () => {
  const off = {...finding, line: 1, support: [{path: 'src/config.c', line: 9, quote: 'return NULL;'}]}
  const {result, requests} = await run(P, [[review([off])], [verdict('confirmed')]])
  assert.equal(requests.length, 2)
  assert.equal(result.findings[0].startLine, 2)
  assert.match(result.findings[0].message, /src\/config\.c:2/)
})

test('the second pass is skipped when the provider refuses the first', async () => {
  const {result} = await run(P, [429], {passes: 2})
  assert.deepEqual(result.incomplete, ['src/run.c (model request failed)'])
})

test('a confirmed duplicate is dropped only if its original is published', async () => {
  const other = {...finding, rule_id: 'LOGIC_ERROR'}
  const judge = first => [['submit_verdicts', {verdicts: [{id: 1, verdict: first, confidence: 95, duplicate_of: 0}, {id: 2, verdict: 'confirmed', confidence: 95, duplicate_of: 1}]}]]
  const both = await run(P, [[review([finding, other])], judge('confirmed')])
  assert.equal(both.result.findings.length, 1)
  const second = await run(P, [[review([finding, other])], judge('rejected')])
  assert.match(second.result.findings[0].message, /LOGIC_ERROR/)
})

test('only three turns may read, however few calls each one has', async () => {
  const read = [['list_files', {}]]
  const {result, requests} = await run(P, [read, read, read, read, [review([])]])
  const replies = requests[4].body.messages.filter(m => m.role === 'tool').map(m => m.content)
  assert.match(replies[3], /Reading budget used up/)
  assert.doesNotMatch(replies[2], /Reading budget/)
  assert.deepEqual(result.incomplete, [])
})

test('a session may report a changed file of another batch, and usage adds up', async () => {
  const big = {path: 'src/big.c', patch: '@@ -0,0 +1,1000 @@\n' + Array.from({length: 1000}, (_, i) => `+int v${i};`).join('\n')}
  const {result, requests} = await run(P, [[review()], [review([finding, {...finding, rule_id: 'LOGIC_ERROR'}])], [['submit_verdicts', {verdicts: [{id: 1, verdict: 'confirmed'}, {id: 2, verdict: 'confirmed', duplicate_of: 1}]}]]], {
    files: [{path: 'src/run.c', patch}, big], maxContextTokens: big.patch.length + 50
  })
  // Both sessions start before either is verified.
  assert.match(requests[1].body.messages[0].content, /reviewing a pull request/)
  assert.equal(result.findings.length, 1)
  assert.equal(result.invalid, 0)
  assert.deepEqual(result.reviewedFiles, ['src/run.c', 'src/big.c'])
  assert.equal(result.rejected, 1)
  assert.equal(result.usage.requests, 3)
})

test('a finding that nothing can set off becomes a minor point, and hides no worse one', async () => {
  const other = {...finding, rule_id: 'LOGIC_ERROR'}
  const judge = ['submit_verdicts', {verdicts: [
    {id: 1, verdict: 'confirmed', severity: 'high', reached_by: 'Nothing in the repository'},
    {id: 2, verdict: 'confirmed', severity: 'medium', reached_by: 'src/run.c:2', duplicate_of: 1}]}]
  const {result} = await run(P, [[review([finding, other])], [judge]])
  assert.equal(result.minor.length, 1)
  assert.match(result.findings[0].message, /MEDIUM \/ LOGIC_ERROR/)
})

test('rejected findings stay rejected when the verifier forgets another one', async () => {
  const other = {...finding, rule_id: 'LOGIC_ERROR', problem: 'Another defect'}
  const {result} = await run(P, [[review([finding, other])], ...Array.from({length: 4}, () => [verdict('rejected', 1)])])
  assert.equal(result.rejected, 1)
  assert.equal(result.findings.length, 1)
  assert.match(result.findings[0].message, /Another defect[^]*Not independently verified/)
})

test('two defects of one rule on one line both reach the verifier', async () => {
  const other = {...finding, problem: 'A different defect'}
  const {result} = await run(P, [[review([finding, other, finding])],
    [['submit_verdicts', {verdicts: [{id: 1, verdict: 'confirmed'}, {id: 2, verdict: 'confirmed'}]}]]])
  assert.equal(result.findings.length, 2)
})

test('logs, minor points and markers give nothing away', async () => {
  const lines = []
  const wrong = {...finding, evidence: 'made_up_line();'}
  await run(P, [[review([wrong])], [review([wrong])], [review([wrong])]], {log: text => lines.push(text)})
  assert.ok(lines.length > 0)
  assert.doesNotMatch(lines.join('\n'), /get_config|made_up/)
  const hash = 'a'.repeat(64)
  const sneaky = {...finding, problem: `Bad \`@octocat\` \`[x](https://evil.example)\` \`<!-- coderabbit:deep-finding-v1:${hash} -->\``}
  const low = ['submit_verdicts', {verdicts: [{id: 1, verdict: 'confirmed', severity: 'low'}]}]
  const minor = (await run(P, [[review([sneaky])], [low]])).result.minor[0]
  assert.doesNotMatch(minor, /@octocat|\]\(https/)
  const posted = (await run(P, [[review([sneaky])], [verdict('confirmed')]])).result.findings[0].message
  assert.equal(posted.includes(`coderabbit:deep-finding-v1:${hash}`), false)
})

test('the concurrency limit holds for reviews and verifiers', async () => {
  const many = Array.from({length: 4}, (_, i) => ({path: `src/f${i}.c`, patch: '@@ -0,0 +1,400 @@\n' + Array.from({length: 400}, (_, n) => `+int v${i}_${n};`).join('\n')}))
  let open = 0
  let most = 0
  const session = () => ({addUser() {}, addToolResults() {}, async next() {
    most = Math.max(most, ++open)
    await new Promise(done => setTimeout(done, 5))
    open--
    return {stop: 'tools', usage: {input: 1, cachedInput: 0, output: 1}, calls: [{id: 'c', name: 'submit_review', input: review([])[1]}]}
  }})
  const options = {files: many, repo: {files: new Map(), omitted: new Set()}, maxContextTokens: many[0].patch.length + 50, createSession: session}
  await run(P, [], {...options, concurrency: 1})
  assert.equal(most, 1)
  most = 0
  await run(P, [], options)
  assert.equal(most, 3)
})

test('the verifier prompt stays within a small context', async () => {
  const body = Array.from({length: 100}, (_, i) => `  int value_${i} = compute_something_long(${i});`)
  const names = Array.from({length: 12}, (_, i) => `src/f${i}.c`)
  const text = i => [`int f${i}(void) {`, ...body, '}'].join('\n')
  const repo = {files: new Map(names.map((name, i) => [name, text(i)])), omitted: new Set()}
  const files = names.map(path => ({path, patch: '@@ -50,1 +50,1 @@\n-old\n+' + body[48]}))
  const found = names.map(path => ({...finding, path, line: 50, evidence: body[48], support: []}))
  const {requests} = await run(P, [[review(found)], [['submit_verdicts', {verdicts: found.map((_, i) => ({id: i + 1, verdict: 'rejected'}))}]]], {repo, files, maxContextTokens: 12000})
  const prompt = requests[1].body.messages[1].content
  assert.ok(prompt.length < 36000, String(prompt.length))
  assert.match(prompt, /value_48/)
})

test('mistral: the nudge after a cut-off reply joins the tool result', async () => {
  const bodies = []
  const replies = [
    {choices: [{finish_reason: 'tool_calls', message: {content: '', tool_calls: [{id: 'a', function: {name: 'grep', arguments: '{}'}}]}}]},
    {choices: [{finish_reason: 'length', message: {content: 'x'}}]}, wire[P]([])]
  const session = createAgentSession({
    connection: {apiKey: 'k', apiBaseUrl: 'https://api.mistral.ai/v1', protocol: P}, model: 'm', system: 's', tools: [], maxOutputTokens: 9, retries: 0,
    fetcher: async (_, init) => { bodies.push(JSON.parse(init.body)); return {ok: true, status: 200, json: async () => replies.shift()} }
  })
  session.addUser('u')
  await session.next()
  session.addToolResults([{id: 'a', content: 'hit', isError: false}])
  assert.equal((await session.next()).stop, 'truncated')
  session.addUser('Be brief.')
  await session.next()
  assert.deepEqual(bodies[2].messages.map(m => m.role), ['system', 'user', 'assistant', 'tool'])
  assert.match(bodies[2].messages[3].content, /hit\n\n\[Be brief\.\]/)
})

test('broken tool arguments are not replayed, and reasoning replay is dropped where refused', async () => {
  const chat = await run(P, [{raw: {choices: [{finish_reason: 'tool_calls', message: {content: null, tool_calls: [{id: 'c', type: 'function', function: {name: 'grep', arguments: '{"query"'}}]}}]}}, [review([])]])
  assert.equal(chat.requests[1].body.messages[2].tool_calls[0].function.arguments, '{}')
  const R = 'openai-responses'
  const responses = await run(R, [400, {raw: {status: 'completed', output: [{type: 'function_call', call_id: 'c', name: 'grep', arguments: '{"query"'}]}}, [review([])]])
  assert.deepEqual(responses.requests.map(r => r.body.include !== undefined), [true, false, false])
  assert.equal(responses.requests[2].body.input[1].arguments, '{}')
  const refused = await run(R, [400, 400])
  assert.equal(refused.result.reviewedFiles.length, 0)
})

test('a fix is posted only when the verifier confirms that it works', async () => {
  const fix = {start_line: 2, end_line: 2, code: 'struct cfg *c = get_config();\nreturn c ? c->timeout : 0;'}
  const judged = extra => ['submit_verdicts', {verdicts: [{id: 1, verdict: 'confirmed', ...extra}]}]
  const good = await run(P, [[review([{...finding, fix}])], [judged({fix_works: true})]], {suggestFixes: true})
  const {message, marker, startLine, endLine} = good.result.findings[0]
  assert.ok(message.includes('```suggestion\n  struct cfg *c = get_config();\n  return c ? c->timeout : 0;\n```'))
  assert.ok(message.endsWith(marker))
  assert.deepEqual([startLine, endLine], [2, 2])
  assert.match(good.requests[1].body.messages[1].content, /replaces lines 2-2:\n {2}struct cfg/)
  for (const extra of [{fix_works: false}, {}, {fix_works: 'true'}]) {
    const {result} = await run(P, [[review([{...finding, fix}])], [judged(extra)]], {suggestFixes: true})
    assert.equal(result.findings.length, 1)
    assert.doesNotMatch(result.findings[0].message, /suggestion/)
  }
  // Without a verdict nobody has checked the fix.
  const failed = await run(P, [[review([{...finding, fix}])], 400], {suggestFixes: true})
  assert.match(failed.result.findings[0].message, /Not independently verified/)
  assert.doesNotMatch(failed.result.findings[0].message, /suggestion/)
})

test('a bad fix costs no extra turn and does not hide the finding', async () => {
  const {result, requests} = await run(P, [
    [review([{...finding, fix: {start_line: 1, end_line: 2, code: 'x'}}])], [verdict('confirmed')]], {suggestFixes: true})
  assert.equal(requests.length, 2)
  assert.equal(result.findings.length, 1)
})

test('a fix over several lines moves the comment to all of them, with the same marker', async () => {
  const wide = {suggestFixes: true, files: [{path: 'src/run.c', patch: '@@ -0,0 +1,3 @@\n+int run(void) {\n+  return get_config()->timeout;\n+}'}]}
  const fix = {start_line: 1, end_line: 3, code: 'int run(void) {\n  return get_config() ? 1 : 0;\n}'}
  const ok = ['submit_verdicts', {verdicts: [{id: 1, verdict: 'confirmed', fix_works: true}]}]
  const [plain, fixed] = [await run(P, [[review()], [ok]], wide), await run(P, [[review([{...finding, fix}])], [ok]], wide)]
  assert.deepEqual([fixed.result.findings[0].startLine, fixed.result.findings[0].endLine], [1, 3])
  assert.equal(fixed.result.findings[0].marker, plain.result.findings[0].marker)
})

test('fixes are neither asked for nor posted unless enabled', async () => {
  const fix = {start_line: 2, end_line: 2, code: 'return 0;'}
  const {result, requests} = await run(P, [[review([{...finding, fix}])], [['submit_verdicts', {verdicts: [{id: 1, verdict: 'confirmed', fix_works: true}]}]]])
  assert.doesNotMatch(result.findings[0].message, /suggestion/)
  assert.doesNotMatch(JSON.stringify(requests.map(r => r.body)), /fix_works|start_line":\{[^}]*replace|Proposed fix/)
})

test('a confirmed finding needs a real quoted line, asked for once', async () => {
  const judge = proof => [['submit_verdicts', {verdicts: [{id: 1, verdict: 'confirmed', confidence: 95, proof}]}]]
  const real = [{path: 'src/config.c', line: 2, quote: 'return NULL;'}]
  const invented = [{path: 'src/config.c', line: 2, quote: 'return malloc(8);'}]
  const repaired = await run(P, [[review()], judge(invented), judge(real)])
  assert.equal(repaired.result.findings.length, 1)
  assert.match(repaired.requests[2].body.messages.at(-1).content, /Finding 1: no line in proof exists/)
  for (const proof of [invented, [], undefined, [{path: 'src/run.c', line: 3, quote: '}'}]]) {
    const {result} = await run(P, [[review()], judge(proof), judge(proof)])
    assert.deepEqual([result.findings.length, result.rejected], [0, 1])
  }
})

test('the verifier has to work through the code before it decides', async () => {
  const {requests} = await run(P, [[review()], [verdict('confirmed')]])
  const tool = requests[1].body.tools.find(item => item.function.name === 'submit_verdicts')
  assert.deepEqual(Object.keys(tool.function.parameters.properties.verdicts.items.properties).slice(0, 5), ['id', 'trace', 'against', 'proof', 'verdict'])
})

test('one pass asks for normal logic and failures together', async () => {
  const {requests} = await run(P, [[review([])]], {passes: 1})
  const [prompt] = requests.map(r => r.body.messages[1].content)
  assert.match(prompt, /correctness in normal use/)
  assert.match(prompt, /returns a partial result or blocks/)
})

test('the verifier may read twice, then has to decide', async () => {
  const read = line => ['read_file', {path: 'src/config.c', start_line: line, end_line: line}]
  const {requests, result} = await run(P, [[review()], [read(1)], [read(2)], [read(3)], [verdict('confirmed')]])
  assert.equal(result.findings.length, 1)
  assert.match(requests[4].body.messages.filter(m => m.role === 'tool').at(-1).content, /Reading budget used up/)
})

test('a defect that was counted but not submitted is asked for once', async () => {
  const counted = (count, findings) => ['submit_review', {...review(findings)[1], defect_count: count}]
  const other = {...finding, rule_id: 'RESOURCE_LEAK', problem: 'Forgotten defect'}
  const both = ['submit_verdicts', {verdicts: [{id: 1, verdict: 'confirmed', confidence: 95}, {id: 2, verdict: 'confirmed', confidence: 95}]}]
  const {result, requests} = await run(P, [[counted(2, [finding])], [counted(2, [finding, other])], [both]])
  assert.equal(result.findings.length, 2)
  assert.match(requests[1].body.messages.at(-1).content, /counted 2 defects but submitted 1/)
  const kept = await run(P, [[counted(2, [finding])], [counted(2, [finding])], [verdict('confirmed')]])
  assert.equal(kept.result.findings.length, 1)
})

test('findings from an earlier submission survive one that only adds the missing', async () => {
  const other = {...finding, rule_id: 'RESOURCE_LEAK', problem: 'Forgotten defect'}
  const both = ['submit_verdicts', {verdicts: [{id: 1, verdict: 'confirmed', confidence: 95}, {id: 2, verdict: 'confirmed', confidence: 95}]}]
  const first = ['submit_review', {...review([finding])[1], defect_count: 2}]
  const {result} = await run(P, [[first], [review([other])], [both]])
  assert.equal(result.findings.length, 2)
})

test('the verifier sees what the PR set out to do', async () => {
  const {requests} = await run(P, [[review()], [verdict('rejected')]], {title: 'Fail closed', description: 'Now throws on empty replies.'})
  assert.match(requests[1].body.messages[1].content, /Title: Fail closed\n\nNow throws on empty replies\./)
  assert.match(requests[1].body.messages[0].content, /names as its purpose/)
})

test('a clean verdict without any look is questioned once, for larger changes only', async () => {
  const big = '@@ -0,0 +1,25 @@\n' + Array.from({length: 25}, (_, i) => `+int v${i} = ${i};`).join('\n')
  const large = {files: [{path: 'src/big.c', patch: big}]}
  const {requests} = await run(P, [[review([])], [review([])]], large)
  assert.match(requests[1].body.messages.at(-1).content, /three riskiest changed functions/)
  await run(P, [[['grep', {query: 'get_config'}]], [review([])]], large)
  await run(P, [[review([])]])
})

test('findings sent as JSON text and unescaped code are understood', async () => {
  const [name, input] = review()
  const asText = await run(P, [[[name, {...input, findings: JSON.stringify(input.findings)}]], [verdict('confirmed')]])
  assert.equal(asText.result.findings.length, 1)
  // As a model writes it: a line break and a lone backslash inside a string.
  const broken = JSON.stringify({...input, summary: 'S'}).replace('"S"', '"a\\s b\nc"')
  assert.throws(() => JSON.parse(broken))
  const call = {id: 'c0', type: 'function', function: {name, arguments: broken}}
  const {result, requests} = await run(P, [
    {raw: {choices: [{finish_reason: 'tool_calls', message: {content: null, tool_calls: [{...call, function: {name: 'grep', arguments: '{"query": "a\\s"}'}}]}}]}},
    {raw: {choices: [{finish_reason: 'tool_calls', message: {content: null, tool_calls: [call]}}]}},
    [verdict('confirmed')]
  ])
  assert.equal(result.findings.length, 1)
  const replayed = requests[1].body.messages.find(m => m.role === 'assistant').tool_calls[0].function.arguments
  assert.deepEqual(JSON.parse(replayed), {query: 'a\\s'})
})

const judgeWith = script => {
  const seen = []
  const queue = [...script]
  const createVerifySession = (system, tools) => {
    seen.push(system)
    return createAgentSession({
      connection: {apiKey: 'k2', apiBaseUrl: 'https://judge.example.com/v1', protocol: P}, model: 'm2',
      system, tools, maxOutputTokens: 1000, retries: 0, delay: async () => {},
      fetcher: async () => {
        const step = queue.shift()
        return typeof step === 'number' ? {ok: false, status: step, json: async () => ({})}
          : {ok: true, status: 200, json: async () => wire[P](step)}
      }
    })
  }
  return {createVerifySession, seen, queue}
}

test('another model can judge the findings, and the review model then stays out of it', async () => {
  const judge = judgeWith([[verdict('rejected')]])
  const {result, requests} = await run(P, [[review()]], judge)
  assert.equal(requests.length, 1)
  assert.equal(judge.seen.length, 1)
  assert.equal(result.findings.length, 0)
  assert.equal(result.rejected, 1)
  assert.equal(result.usage.requests, 2)
})

test('the review model judges when the other model fails or never decides', async () => {
  for (const script of [[429], [503], Array(6).fill([['grep', {query: 'get_config'}]])]) {
    const logs = []
    const judge = judgeWith(script)
    const {result} = await run(P, [[review()], [verdict('confirmed')]], {...judge, log: line => logs.push(line)})
    assert.equal(judge.queue.length, 0)
    assert.equal(result.findings[0].verified, true)
    assert.match(logs.join('\n'), /Verifier model unavailable/)
    assert.doesNotMatch(logs.join('\n'), /Finding verification/)
  }
})

test('half an answer from the other model is not mixed with the review model', async () => {
  const second = {...finding, problem: 'Another defect', rule_id: 'NULL_DEREF'}
  const judge = judgeWith([[verdict('rejected')], 500])
  const {result} = await run(P, [[review([finding, second])], 500], judge)
  // The first model rejected one, but nobody finished the job: keep both, labelled.
  assert.deepEqual(result.findings.map(item => item.verified), [false, false])
})

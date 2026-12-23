import test from 'node:test'
import assert from 'node:assert/strict'
import {createAgentSession} from '../src/agent-llm.ts'
import {resolveLlmConnection} from '../src/llm-provider.ts'

const url = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'

for (const protocol of ['auto', 'openai-chat-completions']) {
  test(`Gemini tool calls keep their thought signatures (${protocol})`, async () => {
    const sent = []
    const calls = [
      {id: 'a', type: 'function', function: {name: 'grep', arguments: '{"q":"x"}'}, extra_content: {google: {thought_signature: 'sig-1'}}},
      {id: 'b', type: 'function', function: {name: 'grep', arguments: 'broken'}, extra_content: {google: {thought_signature: 'sig-2'}}}
    ]
    const session = createAgentSession({
      connection: resolveLlmConnection('gemini', {GEMINI_API_KEY: 'k'}, '', protocol),
      model: 'gemini-3.8-flash', system: 's', maxOutputTokens: 100,
      tools: [{name: 'grep', description: 'd', inputSchema: {type: 'object'}}],
      fetcher: async (to, init) => {
        sent.push({to: String(to), auth: init.headers.authorization, body: JSON.parse(init.body)})
        return new Response(JSON.stringify({choices: [{finish_reason: 'tool_calls', message: {role: 'assistant', tool_calls: calls}}]}))
      }
    })
    session.addUser('go')
    await session.next()
    session.addToolResults([{id: 'a', content: 'r', isError: false}, {id: 'b', content: 'bad', isError: true}])
    await session.next()
    assert.deepEqual(sent.map(s => [s.to, s.auth]), [[url, 'Bearer k'], [url, 'Bearer k']])
    const replayed = sent[1].body.messages.find(m => m.role === 'assistant').tool_calls
    assert.deepEqual(replayed.map(c => c.extra_content.google.thought_signature), ['sig-1', 'sig-2'])
    assert.equal(replayed[1].function.arguments, '{}')
    assert.equal(sent[0].body.reasoning_effort, 'high')
  })
}

test('an overloaded server gets the long wait, other server errors the short one', async () => {
  for (const [status, wait] of [[503, 60000], [500, 1000]]) {
    const waits = []
    let first = true
    const session = createAgentSession({
      connection: resolveLlmConnection('gemini', {GEMINI_API_KEY: 'k'}),
      model: 'm', system: 's', tools: [], maxOutputTokens: 100, retries: 1, rateLimitDelayMs: 60000,
      delay: async ms => { waits.push(ms) },
      fetcher: async () => {
        if (first) { first = false; return new Response('{}', {status}) }
        return new Response(JSON.stringify({choices: [{finish_reason: 'stop', message: {content: 'ok'}}]}))
      }
    })
    session.addUser('go')
    assert.equal((await session.next()).stop, 'end')
    assert.deepEqual(waits, [wait])
  }
})

test('a rate limit waits as long as Google asks, and a used-up day does not wait', async () => {
  const limited = seconds => new Response(JSON.stringify([{error: {code: 429, details: [{retryDelay: `${seconds}s`}]}}]), {status: 429})
  const ask = async seconds => {
    const waits = []
    const session = createAgentSession({
      connection: resolveLlmConnection('gemini', {GEMINI_API_KEY: 'k'}),
      model: 'm', system: 's', tools: [], maxOutputTokens: 100, retries: 2, rateLimitDelayMs: 60000,
      delay: async ms => { waits.push(ms) }, fetcher: async () => limited(seconds)
    })
    session.addUser('go')
    await assert.rejects(session.next(), /LLM HTTP 429/)
    return waits
  }
  assert.deepEqual(await ask('41.5'), [41500, 41500])
  assert.deepEqual(await ask('20110'), [])
})

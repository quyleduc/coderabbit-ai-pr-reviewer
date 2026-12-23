/**
 * Provider-neutral tool-calling session for the deep reviewer: OpenAI Chat
 * Completions, OpenAI Responses and Anthropic Messages. History is append-only so provider prompt
 * caches and reasoning blocks stay valid.
 */
import {createHash} from 'node:crypto'
// eslint-disable-next-line import/extensions
import type {LlmConnection} from './llm-provider.ts'
// eslint-disable-next-line import/extensions
import type {ResponsesRequest} from './responses-client.ts'
// eslint-disable-next-line import/extensions
import {baseUrl, endpoint, postJson} from './llm-adapters.ts'

export interface ToolSpec {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface ToolCall {
  id: string
  name: string
  /** null when the model produced arguments that are not a JSON object. */
  input: Record<string, unknown> | null
}

export interface ToolResult {
  id: string
  content: string
  isError: boolean
}

export interface TokenUsage {
  input: number
  cachedInput: number
  output: number
}

/** Running total for a whole review. */
export interface ReviewUsage extends TokenUsage {
  requests: number
  estimatedInput: number
}

export interface AgentTurn {
  calls: ToolCall[]
  /** A truncated reply is left out of the history, so it can be retried. */
  stop: 'tools' | 'end' | 'truncated' | 'refused'
  usage: TokenUsage
}

export interface AgentSession {
  // eslint-disable-next-line no-unused-vars
  addUser(text: string): void
  // eslint-disable-next-line no-unused-vars
  addToolResults(results: readonly ToolResult[], note?: string): void
  next(): Promise<AgentTurn>
}

export interface AgentSessionOptions {
  connection: LlmConnection
  model: string
  system: string
  tools: readonly ToolSpec[]
  maxOutputTokens: number
  timeoutMs?: number
  retries?: number
  retryRateLimits?: boolean
  rateLimitDelayMs?: number
  fetcher?: ResponsesRequest['fetcher']
  delay?: ResponsesRequest['delay']
}

type Json = Record<string, unknown>

function record(value: unknown): Json | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Json)
    : null
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : 0
}

function parseArguments(raw: unknown): Json | null {
  if (typeof raw !== 'string') return record(raw)
  for (const text of [raw.trim() === '' ? '{}' : raw, repairStrings(raw)]) {
    try {
      return record(JSON.parse(text))
    } catch {
      // Try the repaired text, then give up.
    }
  }
  return null
}

/** Models quote code such as /\\s/ or a line break without escaping it. */
function repairStrings(json: string): string {
  return json.replace(/"(?:[^"\\]|\\[\s\S])*"/g, quoted =>
    quoted
      .replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt])|\\/g, (all, known) =>
        known ? all : '\\\\'
      )
      .replace(
        // eslint-disable-next-line no-control-regex
        /[\u0000-\u001f]/g,
        char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
      )
  )
}

/** Some servers parse replayed arguments and refuse broken JSON. */
function replayable(raw: unknown, input: Json | null): string {
  try {
    if (typeof raw === 'string' && record(JSON.parse(raw))) return raw
  } catch {
    // Fall through to what was understood.
  }
  return JSON.stringify(input ?? {})
}

function callFrom(id: unknown, name: unknown, input: Json | null): ToolCall {
  if (typeof id !== 'string' || !id || typeof name !== 'string' || !name) {
    throw new Error('LLM returned a malformed tool call')
  }
  return {id, name, input}
}

function anthropicSession(options: AgentSessionOptions): AgentSession {
  const messages: Json[] = []
  const url = endpoint(baseUrl(options.connection.apiBaseUrl), 'messages')
  return {
    addUser(text) {
      messages.push({role: 'user', content: [{type: 'text', text}]})
    },
    addToolResults(results, note) {
      // All results must share one user message, before any text block.
      const content: Json[] = results.map(result => ({
        type: 'tool_result',
        // eslint-disable-next-line camelcase
        tool_use_id: result.id,
        content: result.content,
        // eslint-disable-next-line camelcase
        ...(result.isError ? {is_error: true} : {})
      }))
      if (note) content.push({type: 'text', text: note})
      messages.push({role: 'user', content})
    },
    async next() {
      const body = {
        model: options.model,
        // eslint-disable-next-line camelcase
        max_tokens: options.maxOutputTokens,
        // eslint-disable-next-line camelcase
        cache_control: {type: 'ephemeral'},
        system: options.system,
        tools: options.tools.map(tool => ({
          name: tool.name,
          description: tool.description,
          // eslint-disable-next-line camelcase
          input_schema: tool.inputSchema
        })),
        messages
      }
      return postJson(
        url,
        {
          'x-api-key': options.connection.apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json'
        },
        JSON.stringify(body),
        options,
        raw => {
          const root = record(raw)
          if (!root || !Array.isArray(root.content)) {
            throw new Error('Anthropic response has no content')
          }
          const usage = record(root.usage)
          const cached = count(usage?.cache_read_input_tokens)
          const turn: AgentTurn = {
            calls: [],
            stop: 'end',
            usage: {
              input:
                count(usage?.input_tokens) +
                count(usage?.cache_creation_input_tokens) +
                cached,
              cachedInput: cached,
              output: count(usage?.output_tokens)
            }
          }
          const reason = root.stop_reason
          if (reason === 'tool_use') {
            turn.stop = 'tools'
            for (const part of root.content) {
              const item = record(part)
              if (item?.type === 'tool_use') {
                turn.calls.push(
                  callFrom(item.id, item.name, record(item.input))
                )
              }
            }
            if (turn.calls.length === 0) {
              throw new Error('Anthropic response has no tool call')
            }
          } else if (reason === 'refusal') {
            turn.stop = 'refused'
          } else if (reason !== 'end_turn' && reason !== 'stop_sequence') {
            turn.stop = 'truncated'
          }
          // Echo verbatim: thinking blocks are only valid unmodified.
          if (root.content.length > 0 && turn.stop !== 'truncated') {
            messages.push({role: 'assistant', content: root.content})
          }
          return turn
        }
      )
    }
  }
}

function openAiSession(options: AgentSessionOptions): AgentSession {
  const messages: Json[] = [{role: 'system', content: options.system}]
  const base = baseUrl(options.connection.apiBaseUrl)
  const url = endpoint(base, 'chat/completions')
  // OpenAI reasoning models reject max_tokens; most compatible servers only
  // know max_tokens.
  const limitField =
    base.hostname === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens'
  const isMistral = base.hostname === 'api.mistral.ai'
  // Small Gemini models barely think by default and then miss plain bugs.
  const isGoogle = base.hostname === 'generativelanguage.googleapis.com'
  const toolNames = new Map<string, string>()
  let cacheKey: string | undefined
  return {
    addUser(text) {
      const last = messages[messages.length - 1]
      // Mistral documents no user turn directly after tool results.
      if (isMistral && last.role === 'tool') {
        last.content = `${last.content}\n\n[${text}]`
      } else messages.push({role: 'user', content: text})
    },
    addToolResults(results, note) {
      for (const [index, result] of results.entries()) {
        const content = result.isError
          ? `ERROR: ${result.content}`
          : result.content
        // Mistral documents no user turn directly after tool results.
        const inline = isMistral && note && index === results.length - 1
        messages.push({
          role: 'tool',
          ...(isMistral ? {name: toolNames.get(result.id)} : {}),
          // eslint-disable-next-line camelcase
          tool_call_id: result.id,
          content: inline ? `${content}\n\n[${note}]` : content
        })
      }
      if (note && !isMistral) messages.push({role: 'user', content: note})
    },
    async next() {
      const headers: Record<string, string> = {
        authorization: `Bearer ${options.connection.apiKey}`,
        'content-type': 'application/json'
      }
      if (options.connection.apiOrg) {
        headers['openai-organization'] = options.connection.apiOrg
      }
      // Same key for every turn of this session; a hash reveals no content.
      cacheKey ??= createHash('sha256')
        .update(JSON.stringify(messages))
        .digest('hex')
      const body = {
        model: options.model,
        // eslint-disable-next-line camelcase
        ...(isMistral ? {prompt_cache_key: cacheKey} : {}),
        [limitField]: options.maxOutputTokens,
        // eslint-disable-next-line camelcase
        ...(isGoogle ? {reasoning_effort: 'high'} : {}),
        tools: options.tools.map(tool => ({
          type: 'function',
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema
          }
        })),
        messages,
        stream: false
      }
      return postJson(url, headers, JSON.stringify(body), options, raw => {
        const root = record(raw)
        const choices = root?.choices
        const choice = Array.isArray(choices) ? record(choices[0]) : null
        const message = record(choice?.message)
        if (!message) {
          throw new Error('Chat Completions response has no choices')
        }
        const usage = record(root?.usage)
        const turn: AgentTurn = {
          calls: [],
          stop: 'end',
          usage: {
            input: count(usage?.prompt_tokens),
            cachedInput: count(
              record(usage?.prompt_tokens_details)?.cached_tokens
            ),
            output: count(usage?.completion_tokens)
          }
        }
        const rawCalls = Array.isArray(message.tool_calls)
          ? message.tool_calls
          : []
        if (choice?.finish_reason === 'error') {
          throw new Error('Chat Completions generation failed')
        }
        if (
          choice?.finish_reason === 'length' ||
          choice?.finish_reason === 'model_length'
        )
          turn.stop = 'truncated'
        else if (choice?.finish_reason === 'content_filter')
          turn.stop = 'refused'
        else if (rawCalls.length > 0) {
          // Some servers report "stop" alongside tool calls; trust the calls.
          turn.stop = 'tools'
          turn.calls = rawCalls.map(rawCall => {
            const item = record(rawCall)
            const fn = record(item?.function)
            return callFrom(item?.id, fn?.name, parseArguments(fn?.arguments))
          })
          for (const call of turn.calls) toolNames.set(call.id, call.name)
        }
        const echo: Json = {role: 'assistant', content: message.content ?? ''}

        if (rawCalls.length > 0) {
          // eslint-disable-next-line camelcase
          echo.tool_calls = rawCalls.map((rawCall, index) => {
            const fn = record(record(rawCall)?.function)
            const input = turn.calls[index]?.input ?? null
            return {
              ...record(rawCall),
              function: {...fn, arguments: replayable(fn?.arguments, input)}
            }
          })
        }
        // Reasoning models behind compatible APIs may need these replayed.
        for (const key of ['reasoning_content', 'reasoning_details']) {
          if (message[key] !== undefined && message[key] !== null) {
            echo[key] = message[key]
          }
        }
        if (turn.stop !== 'truncated') messages.push(echo)
        return turn
      })
    }
  }
}

function responsesSession(options: AgentSessionOptions): AgentSession {
  const items: unknown[] = []
  let replayReasoning = true
  const url = endpoint(baseUrl(options.connection.apiBaseUrl), 'responses')
  return {
    addUser(text) {
      items.push({role: 'user', content: text})
    },
    addToolResults(results, note) {
      for (const result of results) {
        items.push({
          type: 'function_call_output',
          // eslint-disable-next-line camelcase
          call_id: result.id,
          output: result.isError ? `ERROR: ${result.content}` : result.content
        })
      }
      if (note) items.push({role: 'user', content: note})
    },
    async next() {
      const headers: Record<string, string> = {
        authorization: `Bearer ${options.connection.apiKey}`,
        'content-type': 'application/json'
      }
      if (options.connection.apiOrg) {
        headers['openai-organization'] = options.connection.apiOrg
      }
      const body = {
        model: options.model,
        instructions: options.system,
        // eslint-disable-next-line camelcase
        max_output_tokens: options.maxOutputTokens,
        tools: options.tools.map(tool => ({
          type: 'function',
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
          strict: false
        })),
        input: items,
        // Stateless, so reasoning has to travel with the history.
        store: false,
        ...(replayReasoning ? {include: ['reasoning.encrypted_content']} : {})
      }
      const read = (raw: unknown): AgentTurn => {
        const root = record(raw)
        if (!root || !Array.isArray(root.output)) {
          throw new Error('Responses API returned no output')
        }
        const usage = record(root.usage)
        const turn: AgentTurn = {
          calls: [],
          stop: 'end',
          usage: {
            input: count(usage?.input_tokens),
            cachedInput: count(
              record(usage?.input_tokens_details)?.cached_tokens
            ),
            output: count(usage?.output_tokens)
          }
        }
        if (root.status === 'incomplete') {
          turn.stop =
            record(root.incomplete_details)?.reason === 'content_filter'
              ? 'refused'
              : 'truncated'
        } else if (root.status !== 'completed') {
          throw new Error('Responses API did not complete')
        } else {
          for (const output of root.output) {
            const item = record(output)
            if (item?.type === 'function_call') {
              turn.calls.push(
                callFrom(
                  item.call_id,
                  item.name,
                  parseArguments(item.arguments)
                )
              )
            }
          }
          if (turn.calls.length > 0) turn.stop = 'tools'
        }
        if (turn.stop !== 'truncated') {
          const inputs = new Map(turn.calls.map(call => [call.id, call.input]))
          items.push(
            ...root.output.map(output => {
              const item = record(output)
              return item?.type === 'function_call'
                ? {
                    ...item,
                    arguments: replayable(
                      item.arguments,
                      inputs.get(String(item.call_id)) ?? null
                    )
                  }
                : output
            })
          )
        }
        return turn
      }
      try {
        return await postJson(url, headers, JSON.stringify(body), options, read)
      } catch (error) {
        // Models without reasoning refuse the option; only the first turn asks.
        const refused = (error as Error).message === 'LLM HTTP 400'
        if (!refused || !replayReasoning || items.length > 1) throw error
        replayReasoning = false
        return this.next()
      }
    }
  }
}

export function createAgentSession(options: AgentSessionOptions): AgentSession {
  switch (options.connection.protocol) {
    case 'anthropic-messages':
      return anthropicSession(options)
    case 'openai-chat-completions':
      return openAiSession(options)
    case 'openai-responses':
      return responsesSession(options)
    case 'gemini-generate-content':
      // Google serves the same models over Chat Completions; tool calls carry
      // their thought signatures there and are replayed unchanged.
      return openAiSession({
        ...options,
        connection: {
          ...options.connection,
          apiBaseUrl: `${options.connection.apiBaseUrl.replace(
            /\/+$/,
            ''
          )}/openai`
        }
      })
    default:
      throw new Error('Deep review does not support this LLM protocol')
  }
}

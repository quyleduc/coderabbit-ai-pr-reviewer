import type {
  AgentSession,
  ReviewUsage,
  ToolCall,
  ToolResult
  // eslint-disable-next-line import/extensions
} from './agent-llm.ts'

export interface AgentLimits {
  maxTurns: number
  /** Turns in which tools may be used; one turn may hold many calls. */
  maxReadTurns?: number
  /** Context tokens after which the model must stop reading and submit. */
  maxContextTokens: number
  /** Characters of tool output after which the model must submit. */
  maxReadChars: number
}

export type SubmitCheck<T> =
  | {ok: true; value: T}
  /** Sent back to the model so it can correct and resubmit. */
  | {ok: false; feedback: string}

export interface AgentTask<T> {
  session: AgentSession
  prompt: string
  submitTool: string
  // eslint-disable-next-line no-unused-vars
  onSubmit: (input: Record<string, unknown>) => SubmitCheck<T>
  // eslint-disable-next-line no-unused-vars
  runTool: (call: ToolCall) => Promise<string>
  limits: AgentLimits
  usage: ReviewUsage
}

export type AgentOutcome<T> =
  | {status: 'submitted'; value: T}
  | {status: 'incomplete'; reason: string}

/** Pessimistic for source code, so the budget trips before the real limit. */
const CHARS_PER_TOKEN = 3

/** Runs one model session until it submits a valid answer or hits a limit. */
export async function runAgent<T>(
  task: AgentTask<T>
): Promise<AgentOutcome<T>> {
  const {session, limits, usage, submitTool} = task
  let context = task.prompt.length / CHARS_PER_TOKEN
  let read = 0
  let cutOff = false
  let readTurns = 0
  // The last two turns are for submitting, or the whole session is wasted.
  const full = (turn: number): boolean =>
    turn >= limits.maxTurns - 1 ||
    readTurns >= (limits.maxReadTurns ?? Infinity) ||
    context >= limits.maxContextTokens ||
    read >= limits.maxReadChars
  session.addUser(task.prompt)
  for (let turn = 1; turn <= limits.maxTurns; turn++) {
    usage.requests++
    // Some gateways report too little usage, so keep an independent estimate.
    usage.estimatedInput += Math.round(context)
    const reply = await session.next()
    usage.input += reply.usage.input
    usage.cachedInput += reply.usage.cachedInput
    usage.output += reply.usage.output
    // Trust the provider's count when there is one.
    if (reply.usage.input > 0) {
      context = reply.usage.input + reply.usage.output
    }
    if (reply.stop === 'truncated') {
      // One more chance: the work so far is paid for, and a model that thought
      // for too long usually can answer when told to be brief.
      if (cutOff) return {status: 'incomplete', reason: 'output_limit'}
      cutOff = true
      session.addUser(
        `Your last reply hit the output limit and was lost. Do not analyse further. Call ${submitTool} now, briefly, with what you have established.`
      )
      continue
    }
    if (reply.stop === 'refused') {
      return {status: 'incomplete', reason: 'model_refused'}
    }
    if (reply.calls.length === 0) {
      session.addUser(`Finish by calling the ${submitTool} tool.`)
      continue
    }

    const results: ToolResult[] = []
    const mayRead = !full(turn)
    let used = false
    for (const call of reply.calls) {
      const result: ToolResult = {id: call.id, content: '', isError: true}
      results.push(result)
      if (call.input === null) {
        result.content =
          'Tool arguments must be one valid JSON object. Escape quotes, backslashes and line breaks inside strings, and keep texts short.'
      } else if (call.name === submitTool) {
        const check = task.onSubmit(call.input)
        if (check.ok) return {status: 'submitted', value: check.value}
        result.content = check.feedback
      } else if (
        !mayRead ||
        read >= limits.maxReadChars ||
        context >= limits.maxContextTokens
      ) {
        result.content = `Reading budget used up. Call ${submitTool} now.`
      } else {
        try {
          used = true
          result.content = await task.runTool(call)
          result.isError = false
        } catch (error) {
          result.content = error instanceof Error ? error.message : 'Failed'
        }
      }
      read += result.content.length
      context += result.content.length / CHARS_PER_TOKEN
    }
    if (used) readTurns++
    const left = limits.maxTurns - turn
    session.addToolResults(
      results,
      left <= 2
        ? `${left} turns left. Call ${submitTool} now.`
        : full(turn)
        ? `Reading budget used up. Call ${submitTool} now.`
        : turn >= 2
        ? `Call ${submitTool} next unless one specific open question remains.`
        : undefined
    )
  }
  return {status: 'incomplete', reason: 'turn_limit'}
}

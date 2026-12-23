export type LlmProtocol =
  | 'openai-responses'
  | 'openai-chat-completions'
  | 'anthropic-messages'
  | 'gemini-generate-content'

export interface LlmEnvironment {
  [name: string]: string | undefined
  OPENAI_API_KEY?: string
  OPENROUTER_API_KEY?: string
  FREEMODEL_API_KEY?: string
  ANTHROPIC_API_KEY?: string
  GEMINI_API_KEY?: string
  MISTRAL_API_KEY?: string
  NVIDIA_API_KEY?: string
  LLM_API_KEY?: string
  OPENAI_API_ORG?: string
}

export interface LlmConnection {
  apiKey: string
  apiBaseUrl: string
  protocol: LlmProtocol
  apiOrg?: string
}

const defaultBaseUrls: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  freemodel: 'https://freemodel.in/v1',
  mistral: 'https://api.mistral.ai/v1',
  nvidia: 'https://integrate.api.nvidia.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta'
}

const defaultProtocols: Record<string, LlmProtocol> = {
  openai: 'openai-responses',
  openrouter: 'openai-responses',
  freemodel: 'openai-chat-completions',
  mistral: 'openai-chat-completions',
  nvidia: 'openai-chat-completions',
  anthropic: 'anthropic-messages',
  gemini: 'gemini-generate-content',
  'openai-compatible': 'openai-chat-completions'
}

const protocols = new Set<LlmProtocol>([
  'openai-responses',
  'openai-chat-completions',
  'anthropic-messages',
  'gemini-generate-content'
])

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4) {
    const [, a, b] = ipv4.map(Number)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    )
  }
  if (host.includes(':')) {
    return (
      host === '::' ||
      host === '::1' ||
      /^f[cd][0-9a-f]{2}:/i.test(host) ||
      /^fe[89ab][0-9a-f]:/i.test(host) ||
      host.startsWith('::ffff:')
    )
  }
  return false
}

function safeBaseUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (
      url.protocol === 'https:' &&
      !isPrivateOrLoopbackHost(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    )
  } catch {
    return false
  }
}

/** Resolves a provider preset and an independently selectable wire protocol. */
export function resolveLlmConnection(
  provider: string,
  environment: LlmEnvironment,
  baseUrl = '',
  requestedProtocol = 'auto'
): LlmConnection {
  const defaults = defaultProtocols[provider]
  if (!defaults) throw new Error('Unsupported LLM provider')
  if (
    requestedProtocol !== 'auto' &&
    !protocols.has(requestedProtocol as LlmProtocol)
  ) {
    throw new Error('Unsupported LLM API protocol')
  }

  const protocol =
    requestedProtocol === 'auto' ? defaults : (requestedProtocol as LlmProtocol)
  const defaultBaseUrl = defaultBaseUrls[provider]
  const trimmedBaseUrl = baseUrl.trim()
  // shortcut: freemodel allows baseUrl override because tests/llm-protocols.test.mjs explicitly tests it
  if (
    defaultBaseUrl &&
    provider !== 'freemodel' &&
    trimmedBaseUrl &&
    trimmedBaseUrl !== defaultBaseUrl
  ) {
    if (provider === 'openrouter') {
      throw new Error(
        'OpenRouter uses a fixed endpoint; remove base URL override'
      )
    }
    throw new Error(
      `${provider} uses a fixed endpoint; remove base URL override`
    )
  }
  const apiBaseUrl =
    provider === 'openai-compatible'
      ? trimmedBaseUrl
      : provider === 'gemini' && protocol === 'openai-chat-completions'
      ? `${defaultBaseUrl}/openai`
      : trimmedBaseUrl || defaultBaseUrl
  if (!apiBaseUrl)
    throw new Error('OpenAI-compatible provider requires a base URL')
  if (!safeBaseUrl(apiBaseUrl))
    throw new Error('Unsafe or invalid LLM API base URL')

  const keyName: Record<string, keyof LlmEnvironment> = {
    openai: 'OPENAI_API_KEY',
    openrouter: 'OPENROUTER_API_KEY',
    freemodel: 'FREEMODEL_API_KEY',
    anthropic: 'ANTHROPIC_API_KEY',
    gemini: 'GEMINI_API_KEY',
    mistral: 'MISTRAL_API_KEY',
    nvidia: 'NVIDIA_API_KEY',
    'openai-compatible': 'LLM_API_KEY'
  }
  const providerKey = environment[keyName[provider]]?.trim()
  const apiKey =
    provider === 'freemodel'
      ? providerKey || environment.LLM_API_KEY?.trim()
      : providerKey
  if (!apiKey) throw new Error(`Missing ${provider} provider credentials`)

  return {
    apiKey,
    apiBaseUrl,
    protocol,
    ...(provider === 'openai' && environment.OPENAI_API_ORG
      ? {apiOrg: environment.OPENAI_API_ORG}
      : {})
  }
}

export interface VerifierModel {
  provider: string
  model: string
  connection: LlmConnection
}

/** The optional second model for judging findings; null when none is set. */
export function resolveVerifierModel(
  setting: {provider: string; model: string},
  review: {provider: string; connection: LlmConnection; baseUrl: string},
  environment: LlmEnvironment
): VerifierModel | null {
  const model = setting.model.trim()
  const provider = setting.provider.trim() || review.provider
  if (!model) {
    if (!setting.provider.trim()) return null
    throw new Error('deep_verify_provider needs deep_verify_model')
  }
  return {
    provider,
    model,
    connection:
      provider === review.provider
        ? review.connection
        : resolveLlmConnection(
            provider,
            environment,
            // Every other provider has a fixed address of its own.
            provider === 'openai-compatible' ? review.baseUrl : ''
          )
  }
}

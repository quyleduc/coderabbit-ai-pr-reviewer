# LLM providers and API protocols

The reviewer uses one normalized request: model ID, system instruction, user
prompt, and maximum output tokens. A wire-protocol adapter turns that request
into one provider API call and extracts final text. Review validation remains
shared and still rejects incomplete output, invalid JSON, unsupported findings,
and evidence that does not match the changed source.

This supports non-streaming text requests used by the review workflow. It does
not claim full feature parity for streaming, tool calls, image input,
embeddings, or provider-specific structured-output features.

## Supported provider defaults

| `llm_provider`      | Default protocol          | Default API base URL                               | Credential environment variable        |
| ------------------- | ------------------------- | -------------------------------------------------- | -------------------------------------- |
| `openai`            | `openai-responses`        | `https://api.openai.com/v1`                        | `OPENAI_API_KEY`                       |
| `openrouter`        | `openai-responses`        | `https://openrouter.ai/api/v1`                     | `OPENROUTER_API_KEY`                   |
| `freemodel`         | `openai-chat-completions` | `https://freemodel.in/v1`                          | `FREEMODEL_API_KEY` (or `LLM_API_KEY`) |
| `mistral`           | `openai-chat-completions` | `https://api.mistral.ai/v1`                        | `MISTRAL_API_KEY`                      |
| `nvidia`            | `openai-chat-completions` | `https://integrate.api.nvidia.com/v1`              | `NVIDIA_API_KEY`                       |
| `anthropic`         | `anthropic-messages`      | `https://api.anthropic.com/v1`                     | `ANTHROPIC_API_KEY`                    |
| `gemini`            | `gemini-generate-content` | `https://generativelanguage.googleapis.com/v1beta` | `GEMINI_API_KEY`                       |
| `openai-compatible` | `openai-chat-completions` | Must be configured                                 | `LLM_API_KEY`                          |

`llm_api_protocol: auto` selects the provider default. The supported explicit
values are `openai-responses`, `openai-chat-completions`, `anthropic-messages`,
and `gemini-generate-content`. A protocol can be overridden for compatible
gateways, but a provider's upstream must implement that protocol.

The action's `openai_light_model` and `openai_heavy_model` inputs retain their
historic names; their values are model IDs for the selected provider. For
Anthropic, Gemini, FreeModel, or a custom OpenAI-compatible service, configure
both inputs with model IDs from that service. In the sample review workflow, set
repository variables `LLM_LIGHT_MODEL` and `LLM_HEAVY_MODEL`; it stops with a
clear error if a non-default provider is selected without them. The controlled
live workflows require an explicit model ID on every dispatch.

The `openrouter` profile pins its API base URL to OpenRouter so its API key
cannot be sent to an arbitrary custom host. Other base URL overrides must use
HTTPS. Plain HTTP is accepted only for localhost development.

## Mistral configuration

```yaml
env:
  GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
  MISTRAL_API_KEY: ${{ secrets.MISTRAL_API_KEY }}
with:
  llm_provider: mistral
  openai_heavy_model: mistral-large-latest
  openai_light_model: mistral-small-latest
```

The endpoint is fixed. Deep review sends a `prompt_cache_key`, so repeated history can
be billed at the cached rate. API use needs prepaid credits or a paid plan.

## NVIDIA NIM configuration

```yaml
env:
  GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
  NVIDIA_API_KEY: ${{ secrets.NVIDIA_API_KEY }}
with:
  llm_provider: nvidia
  openai_heavy_model: nvidia/nemotron-3-ultra-550b-a55b
  openai_light_model: nvidia/nemotron-3-ultra-550b-a55b
```

The endpoint is fixed. Model IDs are listed at
<https://integrate.api.nvidia.com/v1/models>; deep review needs one that supports
function calling. The free hosted API is a trial service: its terms limit it to
testing and evaluation, not production, and say not to send confidential
information. Read them before using it on private code.

## Gemini configuration

Create a key in [Google AI Studio](https://aistudio.google.com/apikey) and save it as
the repository secret `GEMINI_API_KEY`:

```yaml
env:
  GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
  GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
with:
  llm_provider: gemini
  openai_heavy_model: gemini-3-flash-preview
  openai_light_model: gemini-3-flash-preview
  deep_max_output_tokens: '32000' # thinking counts too
```

Deep review uses Google's OpenAI-compatible endpoint with the same key; no other
setting is needed. In December 2026 `gemini-3-flash-preview`, `gemini-3.6-flash` and
`gemini-3.8-flash` have a free tier; the newer two were often overloaded (HTTP 503)
when tested. Limits are shown in [AI Studio](https://aistudio.google.com/rate-limit). Google uses free-tier
content to improve its products, so do not use the free tier on private code.

## FreeModel configuration

In a workflow that uses this Action:

```yaml
env:
  GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
  FREEMODEL_API_KEY: ${{ secrets.FREEMODEL_API_KEY }}
with:
  llm_provider: freemodel
  llm_api_protocol: auto
  openai_heavy_model: <model-id-from-FreeModel>
  openai_light_model: <model-id-from-FreeModel>
```

The provider uses the OpenAI Chat Completions request format, `Bearer`
authentication, `/chat/completions`, and the `max_tokens` budget field. The
model ID is independent of the protocol, so a Claude model ID can be selected
through this OpenAI-compatible route.

FreeModel's API reference documents `/chat/completions` and lists `max_tokens`
as the output-budget parameter. Its Claude Code guide also describes
Anthropic-style client configuration, but that does not establish that every
FreeModel account or model supports the native Anthropic `/messages` request
shape. Use the documented Chat Completions protocol unless a native Messages
endpoint has been verified for the specific gateway account.

## Protocol behavior

- **OpenAI Responses:** `POST /responses`, `instructions`, `input`, and
  `max_output_tokens`. Only completed, non-empty final text is accepted.
- **OpenAI Chat Completions:** `POST /chat/completions`, system/user messages,
  `max_tokens`, and `stream: false`. Truncation, tool-only, and empty results
  fail closed.
- **Anthropic Messages:** `POST /messages`, `x-api-key`, required
  `anthropic-version`, `system`, `messages`, and `max_tokens`. Only `end_turn`
  and `stop_sequence` text responses are accepted.
- **Gemini generateContent:** `POST /models/{model}:generateContent`,
  `x-goog-api-key`, `systemInstruction`, `contents`, and
  `generationConfig.maxOutputTokens`. Only `STOP` text responses are accepted.

The adapters use bounded timeouts and retries. They do not print request
prompts, model responses, keys, or raw upstream error bodies. Credentials are
selected by the provider profile and are not copied from one provider variable
to another.

Other vendors that implement OpenAI Chat Completions can use the
`openai-compatible` profile by setting `llm_base_url`, `LLM_API_KEY`, and a
model ID accepted by that gateway. Many inference services expose this protocol.
Vendor-only APIs with a different request/response schema need their own adapter
and are outside this protocol set.

## Verification limits

Protocol tests use simulated HTTP responses to verify URLs, headers, payloads,
response parsing, truncation handling, retry limits, and secret isolation. A
passing test suite is not a live-provider check. A real request requires the
corresponding API key and must be run through the explicitly gated manual live
evaluation workflow.

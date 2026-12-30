import type { ReviewConfig } from './config.ts'
import type { Api, AssistantMessage, Message, Model, Usage } from '@earendil-works/pi-ai'
import type { ModelRegistry } from '@earendil-works/pi-coding-agent'
import { setTimeout as sleep } from 'node:timers/promises'
import { clampThinkingLevel, isRetryableAssistantError } from '@earendil-works/pi-ai'
import { codexAutoReviewModel, codexProvider } from './config.ts'

const codexApi = 'openai-codex-responses'
const firstRetryDelayMs = 250
/** Room left for reasoning and the verdict when a prompt is admitted */
export const outputReserveTokens = 16_384

export type CallFailure = 'input-budget-exceeded' | 'provider-error' | 'invalid-response' | 'timeout' | 'cancelled'
export type CallUsage = Pick<Usage, 'input' | 'cacheRead' | 'output'>

export interface ModelRequest {
  systemPrompt: string
  messages: Message[]
  tokens: number
  reasoning: ReviewConfig['reasoning']
  maxTokens?: number | undefined
}

type CallResult<T> = { ok: true; value: T; reply: AssistantMessage } | { ok: false; failure: CallFailure }

/** A `parse` that throws marks the reply malformed, which is retried like a transient failure */
export type ModelCall = <T>(request: ModelRequest, parse: (text: string) => T) => Promise<CallResult<T>>

export interface ModelCallOptions {
  registry: ModelRegistry
  model: Model<Api>
  maxRetries: number
  sessionId: string
  /** Ends the review: its timeout, the turn, or the session */
  signal: AbortSignal
  /** The timeout alone, which tells it apart from a cancellation */
  timeoutSignal: AbortSignal
  /** Every call adds its usage here, retries included */
  usage: CallUsage
}

/** `codex-auto-review` is hidden from the registry, so it is derived from another model of the Codex provider */
export function resolveReviewModel(registry: ModelRegistry, config: ReviewConfig): Model<Api> | undefined {
  const registered = registry.find(config.provider, config.model)
  if (registered !== undefined || config.provider !== codexProvider || config.model !== codexAutoReviewModel) {
    return registered
  }
  const template = registry.getAll().find(model => model.provider === codexProvider && model.api === codexApi)

  return template && { ...template, id: codexAutoReviewModel, name: 'Codex Auto Review', reasoning: true, input: ['text'] }
}

/** Settles as soon as the signal aborts, since a provider need not honour it promptly */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = Promise.withResolvers<never>()
  const onAbort = (): void => aborted.reject(new Error('aborted'))
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) {
    onAbort()
  }

  return Promise.race([promise, aborted.promise]).finally(() => signal.removeEventListener('abort', onAbort))
}

export function replyText(message: AssistantMessage): string {
  return message.content
    .flatMap(block => (block.type === 'text' ? block.text : []))
    .join('')
    .trim()
}

export function createModelCall(options: ModelCallOptions): ModelCall {
  const { registry, model, maxRetries, signal, timeoutSignal, usage } = options
  const aborted = (): CallResult<never> => ({ ok: false, failure: timeoutSignal.aborted ? 'timeout' : 'cancelled' })

  return async (request, parse) => {
    if (request.tokens + outputReserveTokens > model.contextWindow) {
      return { ok: false, failure: 'input-budget-exceeded' }
    }
    const reasoning = clampThinkingLevel(model, request.reasoning)

    for (let attempt = 0; ; attempt += 1) {
      if (signal.aborted) {
        return aborted()
      }
      let failure: CallFailure = 'provider-error'
      try {
        const stream = registry.streamSimple(
          model,
          { systemPrompt: request.systemPrompt, messages: request.messages },
          {
            maxRetries: 0,
            signal,
            // Its own key, so a review never replaces the main conversation's Codex continuation
            sessionId: `auto-review:${options.sessionId}`,
            ...(reasoning === 'off' ? {} : { reasoning }),
            ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
          },
        )
        const reply = await untilAborted(stream.result(), signal)
        usage.input += reply.usage.input
        usage.cacheRead += reply.usage.cacheRead
        usage.output += reply.usage.output
        if (reply.stopReason === 'error' && (reply.rawStopReason === 'refusal' || !isRetryableAssistantError(reply))) {
          return { ok: false, failure }
        }
        if (reply.stopReason === 'error' || reply.stopReason === 'aborted') {
          throw new Error(reply.errorMessage ?? reply.stopReason)
        }
        failure = 'invalid-response'

        return { ok: true, value: parse(replyText(reply)), reply }
      } catch {
        if (signal.aborted) {
          return aborted()
        }
        if (attempt >= maxRetries) {
          return { ok: false, failure }
        }
      }
      await sleep(firstRetryDelayMs * 4 ** attempt, undefined, { signal }).catch(() => {})
    }
  }
}

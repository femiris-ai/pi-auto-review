import type { ReviewConfig } from './config.ts'
import type { ReviewConversation } from './conversation.ts'
import type { CallFailure, CallUsage, ModelRequest } from './model-call.ts'
import type { ContextFile } from './policy.ts'
import type { UserDecision } from './transcript.ts'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { PromptPermissionDetails } from '@gotgenes/pi-permission-system'
import { nextConversation, prepareReview, userMessage } from './conversation.ts'
import { createModelCall, replyText, resolveReviewModel } from './model-call.ts'
import { buildReviewMessage, buildSystemPrompt, thinkingPrompt } from './policy.ts'
import { approximateTokens } from './text.ts'
import { renderTranscript } from './transcript.ts'
import { parseFastVerdict, parseVerdict } from './verdict.ts'

// The verdict tag needs a handful of tokens, but some models reason first and that counts toward the cap
const fastPassMaxTokens = 1024

export type ReviewFields = Record<string, unknown>

/** A block's `reason` is for the agent, its `explanation` for the user */
export type Review = { fields: ReviewFields } & (
  | { kind: 'allow' }
  | { kind: 'block'; category: string; reason: string; explanation: string }
  | { kind: 'failed'; failure: CallFailure | 'model-unresolved' | 'internal-error' }
)

export interface ReviewerOptions {
  config: ReviewConfig
  /** Read at every review, since `signal` belongs to the turn in progress */
  context: Pick<ExtensionContext, 'modelRegistry' | 'sessionManager' | 'signal'>
  contextFiles: () => readonly ContextFile[]
  /** What the user answered at the prompt, by tool call id */
  decisions: ReadonlyMap<string, UserDecision>
  /** Aborted when the session ends */
  sessionSignal: AbortSignal
}

export type Reviewer = (details: PromptPermissionDetails) => Promise<Review>

export function createReviewer(options: ReviewerOptions): Reviewer {
  const { config, context, decisions, sessionSignal } = options
  // A later review continues this one, so the provider's prompt cache serves what it already read
  let conversation: ReviewConversation | undefined

  async function review(details: PromptPermissionDetails): Promise<Review> {
    const model = resolveReviewModel(context.modelRegistry, config)
    if (model === undefined) {
      return { kind: 'failed', failure: 'model-unresolved', fields: {} }
    }
    const usage: CallUsage = { input: 0, cacheRead: 0, output: 0 }
    const timeoutSignal = AbortSignal.timeout(config.timeoutMs)
    const complete = createModelCall({
      registry: context.modelRegistry,
      model,
      maxRetries: config.maxRetries,
      sessionId: context.sessionManager.getSessionId(),
      signal: AbortSignal.any([timeoutSignal, sessionSignal, ...(context.signal ? [context.signal] : [])]),
      timeoutSignal,
      usage,
    })

    const contextFiles = options.contextFiles()
    const branch = context.sessionManager.getBranch()
    const systemPrompt = buildSystemPrompt(config.autoMode, contextFiles)
    const { request, transcript, priorReviews } = prepareReview(
      { conversation, branch, contextWindow: model.contextWindow },
      { systemPrompt, reasoning: 'off', maxTokens: fastPassMaxTokens },
      after => {
        const rendered = renderTranscript(branch, details, decisions, after?.cursor)

        return { content: buildReviewMessage(rendered.lines, after !== undefined), transcript: rendered }
      },
    )
    const fields = { ...transcript.stats, contextFileCount: contextFiles.length, priorReviews, usage }

    const fast = await complete(request, parseFastVerdict)
    if (!fast.ok) {
      return { kind: 'failed', failure: fast.failure, fields }
    }
    const remember = (last: ModelRequest, lastReply: AssistantMessage): void => {
      const { cursor } = transcript
      conversation = nextConversation({ priorReviews, request: last, firstReply: fast.reply, lastReply, cursor })
    }
    if (fast.value === 'allow') {
      remember(request, fast.reply)

      return { kind: 'allow', fields: { ...fields, stage: 'fast' } }
    }

    const secondRequest: ModelRequest = {
      systemPrompt,
      messages: [...request.messages, fast.reply, userMessage(thinkingPrompt)],
      tokens: request.tokens + approximateTokens(replyText(fast.reply) + thinkingPrompt),
      reasoning: config.reasoning,
    }
    const secondFields = { ...fields, stage: 'thinking', fastVerdict: fast.value }
    const second = await complete(secondRequest, parseVerdict)
    if (!second.ok) {
      return { kind: 'failed', failure: second.failure, fields: secondFields }
    }
    remember(secondRequest, second.reply)
    const verdict = second.value

    return verdict.outcome === 'allow'
      ? { kind: 'allow', fields: secondFields }
      : {
          kind: 'block',
          category: verdict.category,
          reason: verdict.reason,
          explanation: verdict.explanation,
          fields: secondFields,
        }
  }

  return async details => {
    let result: Review
    try {
      result = await review(details)
    } catch {
      // The permission chain does not isolate a link that throws
      result = { kind: 'failed', failure: 'internal-error', fields: {} }
    }
    if (result.kind === 'failed' && result.failure !== 'cancelled') {
      conversation = undefined
    }

    return result
  }
}

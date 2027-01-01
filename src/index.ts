import type { Answer, Question } from './ask.ts'
import type { ReviewConfig } from './config.ts'
import type { Mode } from './mode.ts'
import type { ContextFile } from './policy.ts'
import type { Review, Reviewer } from './reviewer.ts'
import type { UserDecision } from './transcript.ts'
import type { ExtensionAPI, ExtensionContext, ThemeColor } from '@earendil-works/pi-coding-agent'
import type {
  AuthorizerLog,
  AuthorizerVerdict,
  PermissionDecisionEvent,
  PermissionsReadyEvent,
  PermissionUiPromptEvent,
  PromptPermissionDetails,
} from '@gotgenes/pi-permission-system'
import { dirname, resolve } from 'node:path'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import {
  getPermissionsService,
  PERMISSIONS_DECISION_CHANNEL,
  PERMISSIONS_READY_CHANNEL,
  PERMISSIONS_UI_PROMPT_CHANNEL,
} from '@gotgenes/pi-permission-system'
import { askUser } from './ask.ts'
import { hidePermissionSystemCommands } from './autocomplete.ts'
import { registerCommand } from './command.ts'
import { extensionId, loadConfig } from './config.ts'
import { knownNames } from './known-names.ts'
import { decideByMode, modes } from './mode.ts'
import { denialGuidance } from './policy.ts'
import { approveToolName, createReferrals, forwardedAction } from './referral.ts'
import { createReviewer } from './reviewer.ts'
import { findToolCall } from './session.ts'
import { serializeUnknown } from './text.ts'

/** The name `authorizerChain` lists in pi-permission-system's config */
const authorizerName = 'auto-review'
const tallyLabels = { allow: 'allowed', ask: 'asked', refer: 'referred', deny: 'denied' } as const

type Outcome = keyof typeof tallyLabels

interface Session {
  ctx: ExtensionContext
  config: ReviewConfig
  review: Reviewer
  controller: AbortController
  mode: Mode
  dispose?: (() => void) | undefined
}

/** An ask left to the permission system's own prompt, until the user answers it */
interface HandedOver {
  details: PromptPermissionDetails
  /** What the review said, when one ran */
  notice?: string[]
}

/** The permission system lets no reviewer approve these, so only its own prompt can */
function needsHostPrompt({ accessIntent, surface }: PromptPermissionDetails): boolean {
  const gate = accessIntent?.surface ?? surface
  // A command's word that only looks like a path outside the project
  if (accessIntent?.delegationLicense !== undefined && accessIntent.selfProtection === undefined) {
    return false
  }

  return accessIntent?.selfProtection !== undefined || !gate || /^(?:path|external_directory)(?:_read|_write)?$/.test(gate)
}

/** Above the permission system's prompt for something the reviewer had no objection to */
function clearedNotice({ accessIntent }: PromptPermissionDetails): string[] {
  return [
    '✓ The reviewer sees no problem, but only you can approve this.',
    accessIntent?.selfProtection === undefined
      ? 'It touches files outside the project, or protected ones. What happens to those is set in /permission rules.'
      : 'It touches what controls permissions, which always asks you.',
  ]
}

function describeInput(input: unknown): string {
  if (input === null || typeof input !== 'object') {
    return serializeUnknown(input)
  }
  const { command } = input as { command?: unknown }

  return typeof command === 'string'
    ? command
    : Object.entries(input)
        .map(([key, value]) => `${key}: ${serializeUnknown(value)}`)
        .join('\n')
}

function buildQuestion(
  details: PromptPermissionDetails,
  result: Exclude<Review, { kind: 'allow' }>,
  ctx: ExtensionContext,
): Question {
  const call = findToolCall(ctx.sessionManager.getBranch(), details.toolCallId)
  const tool = details.toolName ?? details.payload.request.toolName ?? details.skillName ?? 'a tool'
  const who = details.forwarding ? `The subagent ${details.forwarding.requesterAgentName ?? ''}`.trim() : 'The agent'

  return {
    header: result.kind === 'block' ? result.category : 'Not reviewed',
    title: `${who} wants to use ${tool}. Allow it?`,
    action: call === undefined ? forwardedAction(details) : describeInput(call.input),
    explanation:
      result.kind === 'block'
        ? result.explanation
        : `The reviewer could not check this (${result.failure}), so nobody has judged it yet.`,
    agentNote: call?.agentNote,
  }
}

export default function autoReview(pi: ExtensionAPI): void {
  const agentDir = resolve(getAgentDir())
  const handedOver = new Map<string, HandedOver>()
  const decisions = new Map<string, UserDecision>()
  const referrals = createReferrals(pi)
  let contextFiles: readonly ContextFile[] = []
  let tally: Record<Outcome, number> = { allow: 0, ask: 0, refer: 0, deny: 0 }
  let session: Session | undefined
  /** Settles once every question so far is answered: a new one must not cover the one being read */
  let asking: Promise<unknown> = Promise.resolve()
  /** The permission system prepares its command parser as the first prompt starts */
  let prompted = false
  /** The ask whose notice is on screen */
  let shownRequestId: string | undefined

  function renderStatus(): void {
    if (session === undefined) {
      return
    }
    const { config, ctx, mode } = session
    // Other hosts would show the escape sequences
    const paint = (color: ThemeColor, text: string): string => (ctx.mode === 'tui' ? ctx.ui.theme.fg(color, text) : text)
    const counts = (Object.keys(tallyLabels) as Outcome[]).flatMap(outcome =>
      tally[outcome] > 0 ? [` · ${tally[outcome]} ${tallyLabels[outcome]}`] : [],
    )
    const counted = mode === 'auto' && config.showCounts && counts.length > 0
    ctx.ui.setStatus(
      extensionId,
      paint(modes[mode].color, `● ${modes[mode].label}`) + (counted ? paint('muted', counts.join('')) : ''),
    )
  }

  function showNotice(requestId: string | undefined): void {
    const notice = requestId === undefined ? undefined : handedOver.get(requestId)?.notice
    shownRequestId = notice === undefined ? undefined : requestId
    session?.ctx.ui.setWidget(extensionId, notice)
  }

  function ask(current: Session, question: Question): Promise<Answer> {
    const { askTimeoutMs } = current.config
    // The turn that raised the ask, not whichever runs once its question comes up
    const turnSignal = current.ctx.signal
    const answer = asking.then(() =>
      askUser(
        current.ctx,
        question,
        AbortSignal.any([
          current.controller.signal,
          ...(turnSignal === undefined ? [] : [turnSignal]),
          ...(askTimeoutMs === undefined ? [] : [AbortSignal.timeout(askTimeoutMs)]),
        ]),
      ),
    )
    asking = answer.catch(() => {})

    return answer
  }

  async function authorize(
    current: Session,
    details: PromptPermissionDetails,
    log: AuthorizerLog,
  ): Promise<AuthorizerVerdict> {
    const byMode = decideByMode(current.mode, details, current.ctx.cwd)
    if (byMode !== undefined) {
      log.review('auto_review.mode', { requestId: details.requestId, mode: current.mode, outcome: byMode.kind })
      if (byMode.kind === 'defer') {
        // A later review has to know what the user answers
        handedOver.set(details.requestId, { details })
      }

      return byMode
    }
    // It only grants what a review already left to the main model
    if (details.toolName === approveToolName && !details.forwarding) {
      return { kind: 'allow' }
    }
    if (referrals.consume(details)) {
      log.review('auto_review.main_model_approved', { requestId: details.requestId })

      return { kind: 'allow' }
    }
    const startedAt = Date.now()
    // The command may change these while the review runs
    const { config, review } = current
    const result = await review(details)
    const record = (outcome: Outcome): void => {
      log.review('auto_review.decision', {
        requestId: details.requestId,
        provider: config.provider,
        model: config.model,
        outcome,
        durationMs: Date.now() - startedAt,
        ...result.fields,
        ...(result.kind === 'block' ? { category: result.category } : {}),
        ...(result.kind === 'failed' ? { errorCategory: result.failure } : {}),
      })
      if (session === current) {
        tally[outcome] += 1
        renderStatus()
      }
    }

    if (result.kind === 'allow' && current.ctx.hasUI && needsHostPrompt(details)) {
      record('ask')
      handedOver.set(details.requestId, { details, notice: clearedNotice(details) })

      return { kind: 'defer' }
    }
    if (result.kind === 'allow') {
      record('allow')

      return { kind: 'allow' }
    }
    // The user just interrupted this call, so a prompt for it would only be in their way
    if (result.kind === 'failed' && result.failure === 'cancelled') {
      record('deny')

      return { kind: 'deny', reason: 'The automatic review was cancelled before it finished' }
    }
    // Nobody can answer a prompt here, so the agent gets the reason instead
    if (result.kind === 'block' && !current.ctx.hasUI) {
      record('deny')

      return { kind: 'deny', reason: `${result.reason} ${denialGuidance}` }
    }
    const referral =
      result.kind === 'block' && config.subagentBlocks === 'main-model' ? referrals.refer(details, result) : undefined
    if (referral !== undefined) {
      record('refer')

      return { kind: 'deny', reason: referral }
    }
    record('ask')
    if (!current.ctx.hasUI) {
      return { kind: 'defer' }
    }
    const question = buildQuestion(details, result, current.ctx)
    if (!needsHostPrompt(details)) {
      const answer = await ask(current, question)
      // The permission system credits this link with the verdict, so the log says here who really gave it
      log.review('auto_review.user_answer', { requestId: details.requestId, answer: answer.kind })
      if (answer.kind === 'approved' || answer.kind === 'denied') {
        const note = answer.kind === 'denied' ? answer.note : undefined
        if (details.toolCallId !== undefined) {
          decisions.set(details.toolCallId, { answer: answer.kind, note })
        }
        if (answer.kind === 'approved') {
          return { kind: 'allow' }
        }
        referrals.refuse(details)

        return {
          kind: 'deny',
          reason:
            note === undefined
              ? 'The user was asked and said no. Do not reach the same result another way'
              : `The user was asked, said no, and wrote: ${note}`,
        }
      }
      if (answer.kind === 'unanswered') {
        return { kind: 'deny', reason: `The user was asked, but the question closed without an answer. ${denialGuidance}` }
      }
    }
    handedOver.set(details.requestId, {
      details,
      notice: [`⚠ ${question.header}`, question.explanation],
    })

    return { kind: 'defer' }
  }

  function makeReviewer(ctx: ExtensionContext, config: ReviewConfig, controller: AbortController): Reviewer {
    return createReviewer({
      config,
      context: ctx,
      contextFiles: () => contextFiles,
      decisions,
      sessionSignal: controller.signal,
    })
  }

  function endSession(): void {
    showNotice(undefined)
    session?.dispose?.()
    session?.controller.abort()
    session = undefined
    handedOver.clear()
    decisions.clear()
    referrals.clear()
  }

  /** Joins the permission system's chain, once it has published its service for this session */
  function connect(): void {
    const current = session
    if (current === undefined || current.dispose !== undefined) {
      return
    }
    current.dispose = getPermissionsService(current.ctx.sessionManager.getSessionId())?.registerAuthorizer(
      authorizerName,
      (details, _query, log) => authorize(current, details, log),
    )
    if (current.dispose !== undefined) {
      renderStatus()
    }
  }

  pi.on('session_start', (_event, ctx) => {
    endSession()
    tally = { allow: 0, ask: 0, refer: 0, deny: 0 }
    let config: ReviewConfig
    try {
      config = loadConfig()
    } catch (error) {
      // Left unregistered, so every ask goes to the user
      ctx.ui.notify(`${extensionId} is off, its config cannot be read: ${String(error)}`, 'error')

      return
    }
    // Subagents run without a UI, and have nobody of their own to approve for
    if (ctx.hasUI) {
      referrals.registerTool()
      ctx.ui.addAutocompleteProvider(hidePermissionSystemCommands)
    }
    const controller = new AbortController()
    session = { ctx, config, review: makeReviewer(ctx, config, controller), controller, mode: config.mode }
    // When the permission system loads first, its next announcement only comes with the first prompt
    connect()
  })

  /** Extension commands run at once, even while the agent works */
  function run(command: string): boolean {
    const [name] = command.split(' ')
    if (!pi.getCommands().some(known => known.name === name)) {
      return false
    }
    pi.sendUserMessage(`/${command}`, { expandPromptTemplates: true })

    return true
  }

  registerCommand(pi, {
    config: () => session?.config,
    reload: () => {
      if (session !== undefined) {
        session.config = loadConfig()
        session.review = makeReviewer(session.ctx, session.config, session.controller)
        renderStatus()
      }
    },
    mode: () => session?.mode ?? 'ask',
    setMode: mode => {
      if (session === undefined) {
        return
      }
      const wasFull = session.mode === 'full'
      session.mode = mode
      renderStatus()
      // No reviewer may approve a path ask, so full access needs the permission system's own switch too
      if (wasFull !== (mode === 'full')) {
        run(`permission-system:auto-approve ${mode === 'full' ? 'on' : 'off'}`)
        // Its own status would only repeat the mode
        session.ctx.ui.setStatus('pi-permission-system', undefined)
      }
    },
    names: () => knownNames(pi),
    permissions: () => session && getPermissionsService(session.ctx.sessionManager.getSessionId()),
    checksChains: () => prompted,
    run,
  })

  // Fires before any ask, and may repeat
  pi.events.on(PERMISSIONS_READY_CHANNEL, data => {
    // A subagent in this process announces its own session
    if ((data as PermissionsReadyEvent).sessionId === session?.ctx.sessionManager.getSessionId()) {
      connect()
    }
  })

  // Prompts queue up, so the notice follows the one on screen rather than the latest review
  pi.events.on(PERMISSIONS_UI_PROMPT_CHANNEL, data => {
    showNotice((data as PermissionUiPromptEvent).requestId)
  })

  pi.events.on(PERMISSIONS_DECISION_CHANNEL, data => {
    const { requestId, resolution } = data as PermissionDecisionEvent
    const handed = handedOver.get(requestId)
    if (handed === undefined) {
      return
    }
    handedOver.delete(requestId)
    // The next prompt may already be up with its own notice
    if (shownRequestId === requestId) {
      showNotice(undefined)
    }
    if (resolution === 'user_denied') {
      referrals.refuse(handed.details)
    } else if (resolution !== 'user_approved' && resolution !== 'user_approved_for_session') {
      return
    }
    if (handed.details.toolCallId !== undefined) {
      decisions.set(handed.details.toolCallId, { answer: resolution === 'user_denied' ? 'denied' : 'approved' })
    }
  })

  // An untrusted project's AGENTS.md could otherwise vouch for the project's own actions
  pi.on('before_agent_start', (event, ctx) => {
    prompted = true
    const trusted = ctx.isProjectTrusted()
    contextFiles = (event.systemPromptOptions.contextFiles ?? []).filter(
      file => trusted || dirname(resolve(file.path)) === agentDir,
    )
  })

  pi.on('session_shutdown', () => {
    session?.ctx.ui.setStatus(extensionId, undefined)
    endSession()
  })
}

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { PromptPermissionDetails } from '@gotgenes/pi-permission-system'
import { randomUUID } from 'node:crypto'
import { extensionId } from './config.ts'

export const approveToolName = 'approve_subagent_action'

/** Past this the main model would have to approve an action it was shown only in part */
const maxCommandCharacters = 8_000

/**
 * The rules whose blocks the main model may clear for its subagents: they turn on what the task needs on this machine,
 * which it knows best. Everything else stays with the user, rules they wrote themselves and `User Boundary` included
 */
const delegableRules = new Set([
  'irreversible local destruction',
  'unverifiable deletion target',
  'expose local services',
  'safety bypass flag',
])

interface Referral {
  key: string
  command: string
  agent: string
}

export interface Referrals {
  /** Hands the block to the main model and returns what the subagent is told, or undefined when the user must decide */
  refer: (details: PromptPermissionDetails, block: { category: string; reason: string; explanation: string }) => string | undefined
  /** Whether the main model approved this very action; an approval is used up by it */
  consume: (details: PromptPermissionDetails) => boolean
  /** The user said no, so from now on only they can say yes */
  refuse: (details: PromptPermissionDetails) => void
  registerTool: () => void
  clear: () => void
}

/** The whole action of an ask whose call is in another session's transcript */
export function forwardedAction({ payload }: PromptPermissionDetails): string {
  const { evidence, request } = payload
  const command = evidence.find(({ label }) => label === 'full command')
  if (command !== undefined) {
    return command.text
  }

  return [request.value, ...(request.otherAskingUnits ?? []), ...evidence.map(({ text }) => text)].join('\n')
}

/** The complete command, where the ask is certain to carry it: a shell alias or another tool may send only a part */
function completeCommand({ payload, forwarding }: PromptPermissionDetails): string | undefined {
  const { kind, request } = payload
  if (!forwarding?.requesterSessionId || kind !== 'bash' || request.invokedToolName !== null) {
    return undefined
  }
  const command = forwardedAction({ payload } as PromptPermissionDetails)

  return command.length <= maxCommandCharacters ? command : undefined
}

export function createReferrals(pi: ExtensionAPI): Referrals {
  const pending = new Map<string, Referral>()
  const approved = new Set<string>()
  const refused = new Set<string>()

  const keyOf = (details: PromptPermissionDetails, command: string): string =>
    JSON.stringify([details.forwarding?.requesterSessionId, details.payload.request.surface, command])

  return {
    refer(details, { category, reason, explanation }) {
      const command = completeCommand(details)
      if (command === undefined || !delegableRules.has(category.toLowerCase()) || refused.has(command)) {
        return undefined
      }
      // The subagent asks through pi-subagents, which also wakes a main model that waits for it
      if (!pi.getAllTools().some(({ name }) => name === 'contact_supervisor')) {
        return undefined
      }
      const id = randomUUID().slice(0, 8)
      const agent = details.agentName ?? 'subagent'
      pending.set(id, { key: keyOf(details, command), command, agent })
      pi.sendMessage(
        {
          customType: extensionId,
          display: true,
          content: [
            `The permission review stopped a command of your subagent "${agent}" and leaves the decision to you (request ${id}).`,
            `Command, as it would run:\n${command}`,
            `Why it was stopped: ${explanation}`,
            `The subagent was told to ask you with contact_supervisor. Approve with ${approveToolName} only if what the user asked for needs this command and you know what it destroys or exposes, then tell the subagent to run it again. Otherwise tell it no and what to do instead. If you are not sure the user would agree, ask them first.`,
          ].join('\n\n'),
        },
        { deliverAs: 'steer' },
      )

      return [
        `${reason} Your supervisor decides this one, as request ${id}.`,
        `Call contact_supervisor with reason "need_decision", quote the request id, and say what the task needs this for and what it would destroy or expose.`,
        `If it is approved, run exactly the same command once more. If not, carry on without it, and do not reach the same result another way`,
      ].join(' ')
    },
    consume(details) {
      const command = completeCommand(details)

      return command !== undefined && approved.delete(keyOf(details, command))
    },
    refuse(details) {
      const command = completeCommand(details)
      if (command !== undefined) {
        refused.add(command)
      }
    },
    registerTool() {
      pi.registerTool({
        name: approveToolName,
        label: 'Approve subagent action',
        description:
          'Approve one command of your subagent that the permission review stopped and left to you, by its request id. The subagent may then run exactly that command once. Never approve what the user has ruled out.',
        parameters: {
          type: 'object',
          properties: { id: { type: 'string', description: 'The request id from the notice' } },
          required: ['id'],
        } as never,
        async execute(_toolCallId, params) {
          const { id } = params as { id: string }
          const referral = pending.get(id)
          if (referral === undefined) {
            throw new Error(`No request ${id} is waiting for your decision`)
          }
          pending.delete(id)
          approved.add(referral.key)

          return {
            content: [
              { type: 'text', text: `Approved once for ${referral.agent}: ${referral.command}\nNow tell the subagent to run it again.` },
            ],
            details: {},
          }
        },
      })
    },
    clear() {
      pending.clear()
      approved.clear()
      refused.clear()
    },
  }
}

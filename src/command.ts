import type { ReviewConfig } from './config.ts'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai'
import { codexAutoReviewModel, codexProvider, configPath, saveConfig } from './config.ts'
import { resolveReviewModel } from './model-call.ts'

export interface CommandTarget {
  /** Undefined while the config file cannot be read */
  config: () => ReviewConfig | undefined
  /** Reads the config again and reviews with it from the next ask on */
  reload: () => void
  paused: () => boolean
  setPaused: (paused: boolean) => void
}

const askTimeouts: readonly { label: string; value: number | undefined }[] = [
  { label: 'Wait for me', value: undefined },
  { label: '1 minute', value: 60_000 },
  { label: '5 minutes', value: 300_000 },
  { label: '10 minutes', value: 600_000 },
]

/** The picked option, wrapped so that one whose value is undefined differs from backing out */
async function pick<T>(
  ctx: ExtensionContext,
  title: string,
  options: readonly { label: string; value: T }[],
  current: T,
): Promise<{ value: T } | undefined> {
  const labels = options.map(({ label, value }) => (value === current ? `${label} ✓` : label))
  const chosen = await ctx.ui.select(title, labels)

  return chosen === undefined ? undefined : options[labels.indexOf(chosen)]
}

const asOption = (value: string): { label: string; value: string } => ({ label: value, value })

async function pickModel(
  ctx: ExtensionContext,
  config: ReviewConfig,
): Promise<Pick<ReviewConfig, 'provider' | 'model'> | undefined> {
  const available = ctx.modelRegistry.getAvailable()
  const providers = [...new Set(available.map(model => model.provider))]
  const provider = await pick(
    ctx,
    'Who reviews? The provider receives your session transcript.',
    providers.map(asOption),
    config.provider,
  )
  if (provider === undefined) {
    return undefined
  }
  const models = new Set([
    // Hidden from Pi's own model list
    ...(provider.value === codexProvider ? [codexAutoReviewModel] : []),
    ...available.filter(model => model.provider === provider.value).map(model => model.id),
  ])
  const current = provider.value === config.provider ? config.model : ''
  const model = await pick(ctx, `Reviewer model (${provider.value})`, [...models].map(asOption), current)

  return model && { provider: provider.value, model: model.value }
}

async function pickChange(ctx: ExtensionContext, target: CommandTarget): Promise<Partial<ReviewConfig> | 'paused' | undefined> {
  const config = target.config()!
  const timeout = askTimeouts.find(({ value }) => value === config.askTimeoutMs)?.label ?? `${config.askTimeoutMs! / 1000} seconds`
  const setting = await pick(
    ctx,
    `Auto-review settings\n${configPath()}`,
    [
      { label: `Reviewer: ${config.provider}/${config.model}`, value: 'model' },
      { label: `Reasoning: ${config.reasoning}`, value: 'reasoning' },
      { label: `Unanswered questions: ${timeout === 'Wait for me' ? 'wait for me' : `no after ${timeout}`}`, value: 'timeout' },
      {
        label: `Subagent blocks: ${config.subagentBlocks === 'user' ? 'ask me' : 'ask the main model first'}`,
        value: 'subagents',
      },
      { label: target.paused() ? 'Resume reviews' : 'Pause reviews for this session (every ask comes to you)', value: 'pause' },
    ],
    undefined as string | undefined,
  )
  switch (setting?.value) {
    case 'model':
      return (await pickModel(ctx, config)) ?? {}
    case 'reasoning': {
      const model = resolveReviewModel(ctx.modelRegistry, config)
      const levels = model === undefined ? [config.reasoning] : getSupportedThinkingLevels(model)
      const level = await pick(ctx, 'Reasoning of the second pass', levels.map(value => ({ label: value, value })), config.reasoning)

      return level === undefined ? {} : { reasoning: level.value }
    }
    case 'timeout': {
      const choice = await pick(ctx, 'If you do not answer a question, count it as a no after…', askTimeouts, config.askTimeoutMs)

      return choice === undefined ? {} : { askTimeoutMs: choice.value }
    }
    case 'subagents': {
      const choice = await pick(
        ctx,
        'Who decides when a subagent is blocked? Serious rules always come to you.',
        [
          { label: 'Ask the main model first', value: 'main-model' as const },
          { label: 'Ask me', value: 'user' as const },
        ],
        config.subagentBlocks,
      )

      return choice === undefined ? {} : { subagentBlocks: choice.value }
    }
    case 'pause':
      return 'paused'
    default:
      return undefined
  }
}

export function registerCommand(pi: ExtensionAPI, target: CommandTarget): void {
  pi.registerCommand('auto-review', {
    description: 'Change the automatic permission reviewer, or pause it',
    handler: async (_args, ctx) => {
      if (target.config() === undefined) {
        ctx.ui.notify(`Auto-review is off: ${configPath()} cannot be read. Fix it, then /reload.`, 'error')

        return
      }
      // Back to the menu after every change, until Esc
      for (;;) {
        const change = await pickChange(ctx, target)
        if (change === undefined) {
          return
        }
        if (change === 'paused') {
          target.setPaused(!target.paused())
        } else if (Object.keys(change).length > 0) {
          try {
            saveConfig(change)
            target.reload()
          } catch (error) {
            ctx.ui.notify(`Could not save ${configPath()}: ${String(error)}`, 'error')
          }
        }
      }
    },
  })
}

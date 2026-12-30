import type { ThinkingLevel } from '@earendil-works/pi-ai'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getAgentDir } from '@earendil-works/pi-coding-agent'

export const extensionId = 'pi-auto-review'
export const codexProvider = 'openai-codex'
export const codexAutoReviewModel = 'codex-auto-review'
/** Stands for the built-in entries of a rule list, spliced in where it appears */
export const defaultsEntry = '$defaults'

/** Claude Code's own `autoMode` keys, so rules copied from its settings paste in */
export type RuleListName = 'environment' | 'allow' | 'soft_deny' | 'hard_deny'

export interface ReviewConfig {
  provider: string
  model: string
  /** Used by the second pass; the first runs at the least effort the model has */
  reasoning: ThinkingLevel | 'off'
  /** Total budget of one review, retries included */
  timeoutMs: number
  maxRetries: number
  /** How long a question waits for an answer before it counts as a no; without it, for good */
  askTimeoutMs?: number
  autoMode: Record<RuleListName, string[]>
}

export const defaultConfig: ReviewConfig = {
  provider: codexProvider,
  model: codexAutoReviewModel,
  reasoning: 'medium',
  timeoutMs: 90_000,
  maxRetries: 2,
  autoMode: {
    environment: [defaultsEntry],
    allow: [defaultsEntry],
    soft_deny: [defaultsEntry],
    hard_deny: [defaultsEntry],
  },
}

export function configPath(): string {
  return join(getAgentDir(), 'extensions', extensionId, 'config.json')
}

/** Throws on a file that is not valid JSON; a missing file means the defaults */
export function loadConfig(path: string = configPath()): ReviewConfig {
  let source: string
  try {
    source = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return defaultConfig
    }
    throw error
  }
  const file = JSON.parse(source) as Partial<ReviewConfig>

  return { ...defaultConfig, ...file, autoMode: { ...defaultConfig.autoMode, ...file.autoMode } }
}

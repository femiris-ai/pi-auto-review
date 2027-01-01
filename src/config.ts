import type { StartMode } from './mode.ts'
import type { ThinkingLevel } from '@earendil-works/pi-ai'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { startModes } from './mode.ts'

export const extensionId = 'pi-auto-review'
export const codexProvider = 'openai-codex'
export const codexAutoReviewModel = 'codex-auto-review'
/** Stands for the built-in entries of a rule list, spliced in where it appears */
export const defaultsEntry = '$defaults'

/** Claude Code's own `autoMode` keys, so rules copied from its settings paste in */
export type RuleListName = 'environment' | 'allow' | 'soft_deny' | 'hard_deny'

export interface ReviewConfig {
  /** The mode a session starts in */
  mode: StartMode
  provider: string
  model: string
  /** Used by the second pass; the first runs at the least effort the model has */
  reasoning: ThinkingLevel | 'off'
  /** Total budget of one review, retries included */
  timeoutMs: number
  maxRetries: number
  /** How long a question waits for an answer before it counts as a no; without it, for good */
  askTimeoutMs?: number | undefined
  /** Who decides a subagent's block, where the rule allows the main model to */
  subagentBlocks: 'main-model' | 'user'
  /** Whether the status line counts what the reviews came to */
  showCounts: boolean
  autoMode: Record<RuleListName, string[]>
}

export const defaultConfig: ReviewConfig = {
  mode: 'auto',
  provider: codexProvider,
  model: codexAutoReviewModel,
  reasoning: 'medium',
  timeoutMs: 90_000,
  maxRetries: 2,
  subagentBlocks: 'main-model',
  showCounts: true,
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

/** Throws on a file that is not valid JSON; a missing file sets nothing */
function readConfigFile(): Partial<ReviewConfig> {
  let source: string
  try {
    source = readFileSync(configPath(), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {}
    }
    throw error
  }

  return JSON.parse(source) as Partial<ReviewConfig>
}

export function loadConfig(): ReviewConfig {
  const file = readConfigFile()
  const config = { ...defaultConfig, ...file, autoMode: { ...defaultConfig.autoMode, ...file.autoMode } }

  // Full access and misspelled modes ask instead
  return startModes.includes(config.mode) ? config : { ...config, mode: 'ask' }
}

/** Keeps whatever else the file sets; a field changed to undefined leaves it */
export function saveConfig(change: Partial<ReviewConfig>): void {
  const file = { ...readConfigFile(), ...change }
  mkdirSync(dirname(configPath()), { recursive: true })
  writeFileSync(configPath(), `${JSON.stringify(file, null, 2)}\n`)
}

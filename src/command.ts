import type { ReviewConfig } from './config.ts'
import type { Mode } from './mode.ts'
import type { PanelResult } from './panel.ts'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { configPath, saveConfig } from './config.ts'
import { modeNames, modes } from './mode.ts'
import { PermissionPanel } from './panel.ts'

const rulesCommand = 'permission-system:rules'
const words = [...modeNames, 'rules']

export interface CommandTarget {
  /** Undefined while the config file cannot be read */
  config: () => ReviewConfig | undefined
  /** Reads the config again and reviews with it from the next ask on */
  reload: () => void
  mode: () => Mode
  setMode: (mode: Mode) => void
  /** Runs another extension's command; false when nobody registered it */
  run: (command: string) => boolean
}

async function openPanel(ctx: ExtensionContext, target: CommandTarget): Promise<PanelResult> {
  if (ctx.mode === 'tui') {
    return ctx.ui.custom<PanelResult>(
      (tui, theme, _keybindings, done) =>
        new PermissionPanel({
          mode: target.mode(),
          config: () => target.config()!,
          save: change => {
            try {
              saveConfig(change)
              target.reload()
            } catch (error) {
              ctx.ui.notify(`Could not save ${configPath()}: ${String(error)}`, 'error')
            }
          },
          registry: ctx.modelRegistry,
          theme,
          requestRender: () => tui.requestRender(),
          done,
        }),
    )
  }
  // Other hosts draw their own dialogs and cannot show a component
  const labels = modeNames.map(mode => `${modes[mode].label}: ${modes[mode].description}`)
  const mode = modeNames[labels.indexOf((await ctx.ui.select('What may the agent do in this session?', labels)) ?? '')]

  return mode && { mode }
}

export function registerCommand(pi: ExtensionAPI, target: CommandTarget): void {
  pi.registerCommand('permission', {
    description: `[${words.join('|')}] Choose what the agent may do without asking`,
    getArgumentCompletions: prefix => {
      const matches = words.filter(word => word.startsWith(prefix.trim()))

      return matches.length === 0
        ? null
        : matches.map(word => ({
            value: word,
            label: word,
            description: word === 'rules' ? 'Every rule in effect.' : modes[word as Mode].description,
          }))
    },
    handler: async (args, ctx) => {
      const word = args.trim()
      const mode = modeNames.find(name => name === word)
      if (word !== '' && word !== 'rules' && mode === undefined) {
        ctx.ui.notify(`Usage: /permission [${words.join('|')}]`, 'warning')

        return
      }
      if (word !== 'rules' && target.config() === undefined) {
        ctx.ui.notify(`Permission modes are off: ${configPath()} cannot be read. Fix it, then /reload.`, 'error')

        return
      }
      const result = word === 'rules' ? 'rules' : mode === undefined ? await openPanel(ctx, target) : { mode }
      if (result === 'rules') {
        if (!target.run(rulesCommand)) {
          ctx.ui.notify(`/${rulesCommand} is missing. Is pi-permission-system installed and up to date?`, 'error')
        }
      } else if (result !== undefined) {
        target.setMode(result.mode)
        const { label, description } = modes[result.mode]
        ctx.ui.notify(`${label}: ${description}`, result.mode === 'full' ? 'warning' : 'info')
      }
    },
  })
}

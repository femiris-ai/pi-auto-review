import type { ReviewConfig } from './config.ts'
import type { KnownName } from './known-names.ts'
import type { Mode } from './mode.ts'
import type { Page, PanelResult } from './panel.ts'
import type { PermissionsService } from '@gotgenes/pi-permission-system'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { configPath, saveConfig } from './config.ts'
import { modeNames, modes } from './mode.ts'
import { PermissionPanel } from './panel.ts'
import { ruleFiles } from './rules.ts'

const sessionRulesCommand = 'permission-system:rules'
const words = [...modeNames, 'rules']

export interface CommandTarget {
  /** Undefined while the config file cannot be read */
  config: () => ReviewConfig | undefined
  /** Reads the config again and reviews with it from the next ask on */
  reload: () => void
  mode: () => Mode
  setMode: (mode: Mode) => void
  /** What a rule can be picked from, by surface */
  names: () => Record<string, KnownName[]>
  /** The permission system's own answers, undefined while it is not loaded */
  permissions: () => PermissionsService | undefined
  /** Whether it can take a chain of commands apart yet */
  checksChains: () => boolean
  /** Runs another extension's command; false when nobody registered it */
  run: (command: string) => boolean
}

async function openPanel(ctx: ExtensionContext, target: CommandTarget, page: Page): Promise<PanelResult> {
  if (ctx.mode === 'tui') {
    return ctx.ui.custom<PanelResult>(
      (tui, theme, _keybindings, done) =>
        new PermissionPanel({
          page,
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
          rules: {
            files: ruleFiles(ctx.cwd, ctx.isProjectTrusted()),
            names: target.names(),
            check: command => target.permissions()?.checkPermission('bash', command),
            checksChains: target.checksChains(),
            height: tui.terminal.rows,
            onError: message => ctx.ui.notify(message, 'error'),
          },
          theme,
          requestRender: () => tui.requestRender(),
          done,
        }),
    )
  }
  if (page === 'Rules') {
    return 'session rules'
  }
  // Other hosts draw their own dialogs and cannot show a component
  const labels = modeNames.map(mode => `${modes[mode].label}: ${modes[mode].description}`)
  const mode = modeNames[labels.indexOf((await ctx.ui.select('What may the agent do in this session?', labels)) ?? '')]

  return mode && { mode }
}

export function registerCommand(pi: ExtensionAPI, target: CommandTarget): void {
  pi.registerCommand('permission', {
    description: 'Choose what the agent may do without asking',
    getArgumentCompletions: prefix => {
      const matches = words.filter(word => word.startsWith(prefix.trim()))

      return matches.length === 0
        ? null
        : matches.map(word => ({
            value: word,
            label: word,
            description: word === 'rules' ? 'See and change what runs, asks or is blocked.' : modes[word as Mode].description,
          }))
    },
    handler: async (args, ctx) => {
      const word = args.trim()
      const mode = modeNames.find(name => name === word)
      if (word !== '' && word !== 'rules' && mode === undefined) {
        ctx.ui.notify(`Usage: /permission [${words.join('|')}]`, 'warning')

        return
      }
      if (target.config() === undefined) {
        ctx.ui.notify(`Permission modes are off: ${configPath()} cannot be read. Fix it, then /reload.`, 'error')

        return
      }
      const result = mode === undefined ? await openPanel(ctx, target, word === 'rules' ? 'Rules' : 'Mode') : { mode }
      if (result === 'session rules') {
        if (!target.run(sessionRulesCommand)) {
          ctx.ui.notify(`/${sessionRulesCommand} is missing. Is pi-permission-system installed and up to date?`, 'error')
        }
      } else if (result !== undefined) {
        target.setMode(result.mode)
        const { label, description } = modes[result.mode]
        ctx.ui.notify(`${label}: ${description}`, result.mode === 'full' ? 'warning' : 'info')
      }
    },
  })
}

import type { CommandTarget } from './command.ts'
import type { Mode } from './mode.ts'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { openReviewerMenu, pick, readableConfig, saveChange } from './command.ts'
import { modeNames, modes, startModes } from './mode.ts'

const rulesCommand = 'permission-system:rules'

export interface PermissionTarget extends CommandTarget {
  mode: () => Mode
  setMode: (mode: Mode) => void
  /** Runs another extension's command; false when nobody registered it */
  run: (command: string) => boolean
}

export function registerPermissionCommand(pi: ExtensionAPI, target: PermissionTarget): void {
  const words = [...modeNames, 'rules']

  pi.registerCommand('permission', {
    description: `[${words.join('|')}] Choose what the agent may do without asking`,
    getArgumentCompletions: prefix => {
      const matches = words.filter(word => word.startsWith(prefix.trim()))

      return matches.length === 0
        ? null
        : matches.map(word => ({
            value: word,
            label: word,
            description: word === 'rules' ? 'every rule in effect' : modes[word as Mode].description,
          }))
    },
    handler: async (args, ctx) => {
      const showRules = (): void => {
        if (!target.run(rulesCommand)) {
          ctx.ui.notify(`/${rulesCommand} is missing. Is pi-permission-system installed and up to date?`, 'error')
        }
      }
      const word = args.trim()
      if (word === 'rules') {
        showRules()

        return
      }
      if (readableConfig(ctx, target) === undefined) {
        return
      }
      const switchTo = (mode: Mode): void => {
        target.setMode(mode)
        ctx.ui.notify(`${modes[mode].label}: ${modes[mode].description}.`, mode === 'full' ? 'warning' : 'info')
      }
      if (word !== '') {
        const mode = modeNames.find(name => name === word)
        if (mode === undefined) {
          ctx.ui.notify(`Usage: /permission [${words.join('|')}]`, 'warning')
        } else {
          switchTo(mode)
        }

        return
      }
      for (;;) {
        const config = target.config()!
        const choice = await pick<Mode | 'rules' | 'reviewer' | 'start'>(
          ctx,
          'What may the agent do in this session?\nYour allow and deny rules hold in every mode.',
          [
            ...modeNames.map(mode => ({ label: `${modes[mode].label}: ${modes[mode].description}`, value: mode })),
            { label: 'Rules…', value: 'rules' },
            { label: 'Reviewer settings…', value: 'reviewer' },
            { label: `New sessions start in: ${modes[config.mode].label}`, value: 'start' },
          ],
          target.mode(),
        )
        switch (choice?.value) {
          case undefined:
            return
          case 'rules':
            showRules()

            return
          case 'reviewer':
            await openReviewerMenu(ctx, target)
            break
          case 'start': {
            const start = await pick(
              ctx,
              'Which mode do new sessions start in?',
              startModes.map(mode => ({ label: modes[mode].label, value: mode })),
              config.mode,
            )
            if (start !== undefined) {
              saveChange(ctx, target, { mode: start.value })
            }
            break
          }
          default:
            switchTo(choice!.value as Mode)

            return
        }
      }
    },
  })
}

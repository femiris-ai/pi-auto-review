import type { ReviewConfig } from './config.ts'
import type { Mode } from './mode.ts'
import type { RulesViewOptions } from './rules-view.ts'
import type { ModelRegistry, Theme } from '@earendil-works/pi-coding-agent'
import type { Component, SettingItem } from '@earendil-works/pi-tui'
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai'
import { Key, matchesKey, SettingsList, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import { codexAutoReviewModel, codexProvider } from './config.ts'
import { current, listTheme } from './list.ts'
import { modeNames, modes, startModes } from './mode.ts'
import { resolveReviewModel } from './model-call.ts'
import { RulesView } from './rules-view.ts'

const pages = ['Mode', 'Rules', 'Auto-review'] as const
export type Page = (typeof pages)[number]

/** What closed the panel; everything else is applied while it stays open */
export type PanelResult = { mode: Mode } | 'session rules' | undefined

export interface PanelOptions {
  page: Page
  mode: Mode
  config: () => ReviewConfig
  save: (change: Partial<ReviewConfig>) => void
  registry: ModelRegistry
  rules: Pick<RulesViewOptions, 'files' | 'names' | 'check' | 'checksChains' | 'height' | 'onError'>
  theme: Theme
  requestRender: () => void
  done: (result: PanelResult) => void
}

/** A row that Enter steps through its choices */
interface Row {
  label: string
  description: string
  value: string
  choices: readonly { label: string; choose: () => void }[]
  /** Opens a searchable list instead, for choices too many to step through */
  search?: boolean
}

const maxVisibleRows = 10

/** What the rules page says about an ask */
const askOutcomes: Record<Mode, string> = {
  'read-only': 'Asks you. In Read only, file edits are refused instead.',
  ask: 'Asks you.',
  edits: 'Asks you. In Accept edits, file edits in this project run instead.',
  auto: 'The reviewer checks it, and asks you about what it blocks.',
  full: 'Runs all the same, as the mode is Full access.',
}

const askTimeouts: readonly { label: string; value: number | undefined }[] = [
  { label: 'wait for me', value: undefined },
  { label: 'no after 1 minute', value: 60_000 },
  { label: 'no after 5 minutes', value: 300_000 },
  { label: 'no after 10 minutes', value: 600_000 },
]

const subagentDeciders: readonly { label: string; value: ReviewConfig['subagentBlocks'] }[] = [
  { label: 'main model first', value: 'main-model' },
  { label: 'always me', value: 'user' },
]

export class PermissionPanel implements Component {
  private page: Page
  private list: SettingsList | RulesView
  private searching = false

  constructor(private readonly options: PanelOptions) {
    this.page = options.page
    this.list = this.buildPage()
  }

  invalidate(): void {
    this.list.invalidate()
  }

  handleInput(data: string): void {
    const step = matchesKey(data, Key.tab) ? 1 : matchesKey(data, Key.shift('tab')) ? -1 : 0
    if (step === 0 || this.searching || (this.list instanceof RulesView && this.list.titles.length > 1)) {
      this.list.handleInput(data)
    } else {
      this.page = pages[(pages.indexOf(this.page) + step + pages.length) % pages.length]!
      this.list = this.buildPage()
    }
    this.options.requestRender()
  }

  render(width: number): string[] {
    const { theme } = this.options
    const border = theme.fg('accent', '─'.repeat(width))
    const titles = this.list instanceof RulesView ? this.list.titles : []
    const heading =
      titles.length > 1
        ? theme.bold(titles.join(' > '))
        : pages.map(page => (page === this.page ? theme.bold(page) : theme.fg('muted', page))).join(theme.fg('muted', ' / '))

    return [
      border,
      `  ${heading}`,
      border,
      ...this.list.render(width),
      border,
    ].map(line => (visibleWidth(line) > width ? truncateToWidth(line, width, '') : line))
  }

  private buildPage(): SettingsList | RulesView {
    const { done, mode, rules, theme } = this.options
    if (this.page !== 'Rules') {
      return this.buildList(this.page === 'Mode' ? modes[mode].label : undefined)
    }

    return new RulesView({
      ...rules,
      theme,
      asks: askOutcomes[mode],
      showSessionRules: () => done('session rules'),
      close: () => done(undefined),
    })
  }

  private rows(): Row[] {
    const { config: readConfig, done, registry, save } = this.options
    const config = readConfig()
    switch (this.page) {
      case 'Mode':
        return [
          ...modeNames.map(mode => ({
            label: modes[mode].label,
            description: modes[mode].description,
            value: mode === this.options.mode ? current : '',
            choices: [{ label: current, choose: () => done({ mode }) }],
          })),
          {
            label: 'New sessions start in',
            description: 'The mode a session has until you pick another one here.',
            value: modes[config.mode].label,
            choices: startModes.map(mode => ({ label: modes[mode].label, choose: () => save({ mode }) })),
          },
        ]
      case 'Rules':
        return []
      case 'Auto-review': {
        const model = resolveReviewModel(registry, config)
        const levels = model === undefined ? [config.reasoning] : getSupportedThinkingLevels(model)

        return [
          {
            label: 'Reviewer',
            description: 'The model that judges each action. Its provider receives your session transcript, without tool output.',
            value: `${config.provider}/${config.model}`,
            choices: reviewers(registry).map(({ provider, id }) => ({
              label: `${provider}/${id}`,
              choose: () => save({ provider, model: id }),
            })),
            search: true,
          },
          {
            label: 'Reasoning',
            description: 'How hard the reviewer thinks about an action its quick first look would block.',
            value: config.reasoning,
            choices: levels.map(reasoning => ({ label: reasoning, choose: () => save({ reasoning }) })),
          },
          {
            label: 'Unanswered questions',
            description: 'What happens when a blocked action asks you and you do not answer.',
            value:
              askTimeouts.find(({ value }) => value === config.askTimeoutMs)?.label ??
              `no after ${config.askTimeoutMs! / 1000} seconds`,
            choices: askTimeouts.map(({ label, value }) => ({ label, choose: () => save({ askTimeoutMs: value }) })),
          },
          {
            label: 'Blocked subagents ask',
            description: 'The main model may only clear deletions, exposed local services and skipped safety checks. The rest always asks you.',
            value: subagentDeciders[config.subagentBlocks === 'user' ? 1 : 0]!.label,
            choices: subagentDeciders.map(({ label, value }) => ({ label, choose: () => save({ subagentBlocks: value }) })),
          },
          {
            label: 'Counts',
            description: 'Whether the status line says how many actions were allowed, asked about, referred and denied.',
            value: config.showCounts ? 'shown' : 'hidden',
            choices: [
              { label: 'shown', choose: () => save({ showCounts: true }) },
              { label: 'hidden', choose: () => save({ showCounts: false }) },
            ],
          },
        ]
      }
    }
  }

  /** Built anew after each change, since one setting can change the choices of another */
  private buildList(selected?: string): SettingsList {
    const rows = this.rows()
    const choose = (row: Row, label: string): void => {
      row.choices.find(choice => choice.label === label)!.choose()
      this.searching = false
      this.list = this.buildList(row.label)
    }
    const items = rows.map((row): SettingItem => {
      const item: SettingItem = { id: row.label, label: row.label, description: row.description, currentValue: row.value }
      if (row.search !== true) {
        return { ...item, values: row.choices.map(({ label }) => label) }
      }

      return {
        ...item,
        submenu: (_value, close) => {
          this.searching = true

          return this.searchList(row, label => {
            this.searching = false
            close(label)
          })
        },
      }
    })
    const list = new SettingsList(
      items,
      maxVisibleRows,
      {
        ...listTheme(this.options.theme),
        // Pi's own hint names the keys as the user bound them, but not the one that turns the page
        hint: text =>
          this.options.theme.fg('dim', text.replace(' · ', ' · tab to switch pages · ').replace(/cancel$/, 'close')),
      },
      (id, label) => choose(rows.find(row => row.label === id)!, label),
      () => this.options.done(undefined),
    )
    if (selected !== undefined) {
      list.selectItem(selected)
    }

    return list
  }

  private searchList(row: Row, close: (label?: string) => void): SettingsList {
    const list = new SettingsList(
      row.choices.map(({ label }) => ({
        id: label,
        label,
        currentValue: label === row.value ? current : '',
        values: [current],
      })),
      maxVisibleRows,
      listTheme(this.options.theme),
      label => close(label),
      () => close(),
      { enableSearch: true },
    )
    list.selectItem(row.value)

    return list
  }
}

function reviewers(registry: ModelRegistry): { provider: string; id: string }[] {
  const available = registry.getAvailable().map(({ provider, id }) => ({ provider, id }))
  // Hidden from Pi's own model list
  const codex = { provider: codexProvider, id: codexAutoReviewModel }
  const usable = available.some(({ provider }) => provider === codexProvider)
  const listed = available.some(({ provider, id }) => provider === codex.provider && id === codex.id)

  return usable && !listed ? [codex, ...available] : available
}

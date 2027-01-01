import type { KnownName } from './known-names.ts'
import type { Action, Rule, RuleFile, Scope } from './rules.ts'
import type { Theme } from '@earendil-works/pi-coding-agent'
import type { Component } from '@earendil-works/pi-tui'
import type { PermissionCheckResult } from '@gotgenes/pi-permission-system'
import { homedir } from 'node:os'
import { Input, SettingsList, wrapTextWithAnsi } from '@earendil-works/pi-tui'
import { current, listTheme } from './list.ts'
import { anything, fileForNewRule, normally, overriddenBy, readRules, removeRule, setRule, shellTools } from './rules.ts'

export interface RulesViewOptions {
  files: readonly RuleFile[]
  /** What an exception can be picked from, by surface */
  names: Readonly<Record<string, readonly KnownName[]>>
  /** What the permission system itself would do with a command */
  check: (command: string) => PermissionCheckResult | undefined
  /** False until the permission system can take a chain of commands apart */
  checksChains: boolean
  /** What becomes of an ask in the current mode */
  asks: string
  theme: Theme
  /** The height of the terminal */
  height: number
  onError: (message: string) => void
  /** Opens the permission system's own list, the only one that has the approvals of this session */
  showSessionRules: () => void
  close: () => void
}

interface Kind {
  surface: string
  label: string
  about: string
  /** Asks for the pattern of an exception */
  prompt: string
  /**
   * Does nothing at all until it has a rule, where the rest do what other tools normally do. One for everything would
   * shut every tool out of every file, so none is offered
   */
  guard?: true
  /** The permission system takes only the user's own answer about these */
  onlyUser?: true
}

const pathPrompt = 'Which files? src/* is everything below src, *.env any file ending in .env, and ~/ your home.'

const kinds: readonly Kind[] = [
  {
    surface: 'bash',
    label: 'Run commands',
    about: 'Shell commands. Each command of a chain is checked, and the strictest answer counts.',
    prompt: 'Which commands? git push * is every git push, with or without more behind it.',
  },
  { surface: 'read', label: 'Read files', about: 'Opening files with the read tool.', prompt: pathPrompt },
  { surface: 'write', label: 'Write files', about: 'Creating files, or replacing them whole.', prompt: pathPrompt },
  { surface: 'edit', label: 'Edit files', about: 'Changing parts of existing files.', prompt: pathPrompt },
  { surface: 'grep', label: 'Search in files', about: 'Searching with the grep tool.', prompt: pathPrompt },
  { surface: 'find', label: 'Find files', about: 'Searching for names with the find tool.', prompt: pathPrompt },
  { surface: 'ls', label: 'List folders', about: 'Listing with the ls tool.', prompt: pathPrompt },
  {
    surface: 'external_directory',
    label: 'Outside the project',
    about: 'Files outside the project folder, by any tool or command. Checked on top of the rules above.',
    prompt: pathPrompt,
    onlyUser: true,
  },
  {
    surface: 'path',
    label: 'Protected files',
    about: 'Files to guard from every tool and command at once, such as *.env. Checked on top of the rules above.',
    prompt: pathPrompt,
    guard: true,
    onlyUser: true,
  },
  {
    surface: 'mcp',
    label: 'Use MCP tools',
    about: 'Tools of MCP servers.',
    prompt: 'Which tools? mcp__github__* is every tool of the server github, mcp__github__search_code a single one.',
  },
  {
    surface: 'skill',
    label: 'Load skills',
    about: 'Skills, whether you or the agent load them.',
    prompt: 'Which skills? Type a name. * stands for any text, as in test-*.',
  },
]

/** Narrower versions of the kinds above, listed only once they have a rule */
const directionalKinds: readonly Kind[] = [
  { surface: 'external_directory_read', label: 'Outside: reading', about: 'Reading outside the project folder. Wins over "Outside the project".', prompt: pathPrompt, onlyUser: true },
  { surface: 'external_directory_write', label: 'Outside: writing', about: 'Writing outside the project folder. Wins over "Outside the project".', prompt: pathPrompt, onlyUser: true },
  { surface: 'path_read', label: 'Protected: reading', about: 'Files to guard from being read. Wins over "Protected files".', prompt: pathPrompt, guard: true, onlyUser: true },
  { surface: 'path_write', label: 'Protected: writing', about: 'Files to guard from being written. Wins over "Protected files".', prompt: pathPrompt, guard: true, onlyUser: true },
]

/** Its exceptions are surfaces of their own, named after the tool, where those of other kinds are patterns */
const otherTools: Kind = {
  surface: anything,
  label: 'Use other tools',
  about: 'Tools of Pi and its extensions. What is normal here also holds above where nothing else is set.',
  prompt: 'Which tool? Type its name. * stands for any text, as in lsp_*.',
}

const ownKinds = new Set([...kinds, ...directionalKinds, otherTools].map(({ surface }) => surface))

const words: Record<Action, { word: string; choice: string; color: 'success' | 'warning' | 'error' }> = {
  allow: { word: 'runs', choice: 'Run it', color: 'success' },
  ask: { word: 'asks', choice: 'Ask', color: 'warning' },
  deny: { word: 'blocked', choice: 'Block it', color: 'error' },
}
const actions = Object.keys(words) as Action[]
const places: Record<Scope, string> = { global: 'everywhere', project: 'this project' }

const shortPath = (path: string): string => (path.startsWith(`${homedir()}/`) ? `~${path.slice(homedir().length)}` : path)
const idOf = ({ file, surface, pattern }: Omit<Rule, 'action'>): string => JSON.stringify([file.path, surface, pattern])

/** Colours the word for an action, and leaves what follows it grey */
function paint(theme: Theme, text: string): string {
  const known = Object.values(words).find(({ word }) => text === word || text.startsWith(`${word} `))

  return known === undefined
    ? theme.fg('muted', text)
    : theme.fg(known.color, known.word) + theme.fg('muted', text.slice(known.word.length))
}

interface Row {
  id: string
  label: string
  value?: string
  description: string
  choose: () => void
}

interface Screen {
  title: string
  build: (screen: Screen) => Component
  component?: Component
  /** The row the cursor starts on, and returns to */
  selected?: string | undefined
}

/** The rules as lists that open from one another, each change written at once */
export class RulesView implements Component {
  private readonly screens: Screen[] = []

  constructor(private readonly options: RulesViewOptions) {
    this.open('Rules', screen => this.kindList(screen))
  }

  /** The way to the list on screen; a single title means the first one */
  get titles(): string[] {
    return this.screens.map(({ title }) => title)
  }

  invalidate(): void {
    this.component.invalidate()
  }

  handleInput(data: string): void {
    this.component.handleInput?.(data)
  }

  render(width: number): string[] {
    return [...this.component.render(width)]
  }

  private get component(): Component {
    return this.screens.at(-1)!.component!
  }

  private open(title: string, build: Screen['build'], selected?: string): void {
    const screen: Screen = { title, build, selected }
    screen.component = build(screen)
    this.screens.push(screen)
  }

  /** Returns to `target`, or else to the list before, and brings it up to date */
  private back(target = this.screens.at(-2)): void {
    if (target === undefined) {
      this.options.close()

      return
    }
    this.screens.splice(this.screens.indexOf(target) + 1)
    const screen = target
    screen.component = screen.build(screen)
  }

  /** False when a file could not be read or written, which the user is told */
  private attempt(change: () => void): boolean {
    try {
      change()

      return true
    } catch (error) {
      this.options.onError(error instanceof Error ? error.message : String(error))

      return false
    }
  }

  private rules(): Rule[] {
    let rules: Rule[] = []
    this.attempt(() => {
      rules = readRules(this.options.files)
    })

    return rules
  }

  private explain(action: Action, { onlyUser }: Kind): string {
    return {
      allow: 'Runs without asking anyone.',
      ask: onlyUser ? 'Asks you every time, except in Full access. The reviewer may not decide about these.' : this.options.asks,
      deny: 'Never runs, in any mode, and the agent is told so.',
    }[action]
  }

  private list(screen: Screen, rows: readonly Row[], enableSearch = false): SettingsList {
    const { height, theme } = this.options
    const first = this.screens.length === 0 || this.screens[0] === screen
    const list = new SettingsList(
      rows.map(({ id, label, value = '', description }) => ({ id, label, description, currentValue: value, values: [value] })),
      Math.max(3, Math.min(16, height - 12)),
      {
        ...listTheme(theme),
        value: text => paint(theme, text),
        hint: text =>
          theme.fg(
            'dim',
            first
              ? text.replace('to change · ', 'to open · tab to switch pages · ').replace(/cancel$/, 'close')
              : text.replace('to change', 'to choose').replace(/cancel$/, 'go back'),
          ),
      },
      id => {
        screen.selected = id
        rows.find(row => row.id === id)!.choose()
      },
      () => this.back(),
      { enableSearch },
    )
    if (screen.selected !== undefined) {
      list.selectItem(screen.selected)
    }

    return list
  }

  private kindList(screen: Screen): Component {
    const rules = this.rules()
    const used = new Set(rules.map(({ surface }) => surface))

    return this.list(screen, [
      ...[...kinds, ...directionalKinds.filter(({ surface }) => used.has(surface)), otherTools].map(
        (kind): Row => ({
          id: kind.surface,
          label: kind.label,
          value: this.summary(rules, kind),
          description: kind.about,
          choose: () => this.open(kind.label, opened => this.ruleList(opened, kind)),
        }),
      ),
      {
        id: 'try',
        label: 'Try a command…',
        description: 'Type a command to see what the rules do with it. It does not run.',
        choose: () => this.open('Try a command', () => new CommandTest(this.options, () => this.back())),
      },
      {
        id: 'session',
        label: 'Allowed for now…',
        description: 'What you allowed for this session only, in the list of pi-permission-system.',
        choose: () => this.options.showSessionRules(),
      },
    ])
  }

  private exceptions(rules: readonly Rule[], kind: Kind): Rule[] {
    return rules.filter(({ surface, pattern }) =>
      kind === otherTools ? !ownKinds.has(surface) && pattern === anything : surface === kind.surface && pattern !== anything,
    )
  }

  private summary(rules: readonly Rule[], kind: Kind): string {
    const { action, rule } = normally(rules, kind.surface)
    const count = this.exceptions(rules, kind).length
    const counted = (noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`
    if (kind.guard && rule === undefined) {
      return count === 0 ? 'none' : counted('rule')
    }

    return words[action].word + (count === 0 ? '' : ` · ${counted('exception')}`)
  }

  private ruleList(screen: Screen, kind: Kind): Component {
    const rules = this.rules()
    const { action, rule } = normally(rules, kind.surface)
    const exceptions = this.exceptions(rules, kind)
    const noun = kind.guard ? 'rule' : 'exception'
    const showPlace = exceptions.some(({ file }) => file.scope === 'project')

    return this.list(screen, [
      // Shown for a guard only to take it back
      ...(kind.guard && rule === undefined
        ? []
        : [
            {
              id: anything,
              label: kind.guard ? 'Every file' : 'Normally',
              value: words[action].word,
              description:
                rule === undefined
                  ? `${this.explain(action, kind)} Has no rule of its own, so it does what is normal for other tools.`
                  : `${this.explain(action, kind)} Set in ${shortPath(rule.file.path)}.`,
              choose: () => this.openNormally(kind.guard ? 'Every file' : 'Normally', kind),
            },
          ]),
      ...exceptions.map((exception): Row => {
        const { file, surface, pattern } = exception
        const name = this.nameOf(exception)
        const winner = overriddenBy(rules, exception)
        const effect = winner === undefined ? words[exception.action].word : 'no effect'

        return {
          id: idOf(exception),
          label: name,
          value: showPlace ? `${effect} · ${places[file.scope]}` : effect,
          description:
            winner === undefined
              ? `${this.explain(exception.action, kind)} Set in ${shortPath(file.path)}.`
              : `"${kind !== otherTools && winner.pattern === anything ? (kind.guard ? 'Every file' : 'Normally') : this.nameOf(winner)}", set in ${shortPath(winner.file.path)}, comes later and covers it.`,
          choose: () =>
            this.openActions(kind, name, exception.action, next => setRule(file, surface, pattern, next), {
              label: `Remove this ${noun}`,
              description: kind.guard ? 'The other rules decide alone then.' : 'It goes by what is normal then, or by a wider exception.',
              choose: () => removeRule(exception),
            }),
        }
      }),
      {
        id: 'add',
        label: kind.guard ? 'Protect files…' : 'Add an exception…',
        description: kind.guard ? 'Name files that no tool or command may touch.' : 'Something to handle differently from what is normal.',
        choose: () => this.addException(screen, kind),
      },
    ])
  }

  private openNormally(title: string, kind: Kind): void {
    const rules = this.rules()
    const { rule } = normally(rules, kind.surface)
    this.openActions(
      kind,
      title,
      rule?.action,
      action =>
        setRule(rule?.file ?? fileForNewRule(this.options.files, rules, 'global', kind.surface, anything), kind.surface, anything, action),
      rule === undefined || kind.surface === anything
        ? undefined
        : {
            label: kind.guard ? 'Remove this rule' : 'Like other tools',
            description: kind.guard ? 'The other rules decide alone then.' : 'Removes the rule, so that it does what is normal for other tools.',
            choose: () => removeRule(rule),
          },
    )
  }

  /** Lists the three actions, and returns to `target`, or else to the list before, once one is written */
  private openActions(
    kind: Kind,
    title: string,
    chosen: Action | undefined,
    choose: (action: Action) => void,
    removal?: Pick<Row, 'label' | 'description' | 'choose'>,
    target?: Screen,
  ): void {
    const apply = (change: () => void): void => {
      if (this.attempt(change)) {
        this.back(target)
      }
    }
    this.open(
      title,
      screen =>
        this.list(screen, [
          ...actions.map(action => ({
            id: action,
            label: words[action].choice,
            value: action === chosen ? current : '',
            description: this.explain(action, kind),
            choose: () => apply(() => choose(action)),
          })),
          ...(removal === undefined ? [] : [{ ...removal, id: 'remove', choose: () => apply(removal.choose) }]),
        ]),
      chosen,
    )
  }

  /** What the user knows a pattern by, where it is that of a server, its tool or the like */
  private nameOf({ surface, pattern: own }: Pick<Rule, 'surface' | 'pattern'>): string {
    const pattern = ownKinds.has(surface) ? own : surface
    const names = this.options.names[surface] ?? []

    return names.flatMap(one => [one, ...(one.members ?? [])]).find(one => one.pattern === pattern)?.name ?? pattern
  }

  /** Picks what the exception is about, then where it holds when there is a choice, then what to do */
  private addException(target: Screen, kind: Kind): void {
    const names = this.namesFor(kind)
    const title = kind.guard ? 'New rule' : 'New exception'
    const typed = (): Component =>
      new PatternInput(this.options.theme, kind, () => this.back(), pattern => this.placeException(target, kind, pattern))
    if (names.length === 0) {
      this.open(title, typed)

      return
    }
    this.open(title, screen =>
      this.list(
        screen,
        [
          ...names.map((one): Row => this.nameRow(target, kind, one)),
          {
            id: 'type',
            label: 'Type a name…',
            description: 'For one that is not listed, or several at once.',
            choose: () => this.open('By name', typed),
          },
        ],
        true,
      ),
    )
  }

  private namesFor(kind: Kind): readonly KnownName[] {
    const names = this.options.names[kind.surface] ?? []
    if (kind !== otherTools) {
      return names
    }
    const elsewhere = new Set(ownKinds)
    this.attempt(() => shellTools(this.options.files).forEach(name => elsewhere.add(name)))

    return names.filter(({ pattern }) => !elsewhere.has(pattern))
  }

  private nameRow(target: Screen, kind: Kind, { pattern, label, description, origin = '', members }: KnownName): Row {
    const choose = (): void => this.placeException(target, kind, pattern)
    if (members === undefined) {
      return { id: pattern, label, value: origin, description, choose }
    }

    return {
      id: pattern,
      label,
      value: members.length === 0 ? 'connecting' : `${members.length} tool${members.length === 1 ? '' : 's'}`,
      description,
      choose: () =>
        this.open(label, screen =>
          this.list(
            screen,
            [
              { id: pattern, label: 'All its tools', description: 'Those it gets later included.', choose },
              ...members.map(one => this.nameRow(target, kind, one)),
            ],
            true,
          ),
        ),
    }
  }

  private placeException(target: Screen, kind: Kind, picked: string): void {
    const [surface, pattern] = kind === otherTools ? [picked, anything] : [kind.surface, picked]
    const name = this.nameOf({ surface, pattern })
    const openActions = (title: string, scope: Scope): void =>
      this.openActions(
        kind,
        title,
        undefined,
        action => {
          const { files } = this.options
          const file = fileForNewRule(files, readRules(files), scope, surface, pattern)
          setRule(file, surface, pattern, action)
          target.selected = idOf({ file, surface, pattern })
        },
        undefined,
        target,
      )
    if (!this.options.files.some(({ scope }) => scope === 'project')) {
      openActions(name, 'global')

      return
    }
    this.open(name, screen =>
      this.list(screen, [
        {
          id: 'global',
          label: 'Everywhere',
          description: 'Holds in every project.',
          choose: () => openActions(places.global, 'global'),
        },
        {
          id: 'project',
          label: 'Only in this project',
          description: 'Kept in .pi/extensions/pi-permission-system/config.local.json, which is yours and not for committing.',
          choose: () => openActions(places.project, 'project'),
        },
      ]),
    )
  }
}

/** A line to type in, with text above and below it */
abstract class TypedScreen implements Component {
  protected readonly input = new Input()

  constructor(
    protected readonly theme: Theme,
    back: () => void,
  ) {
    this.input.focused = true
    this.input.onEscape = back
  }

  invalidate(): void {
    this.input.invalidate()
  }

  handleInput(data: string): void {
    this.input.handleInput(data)
  }

  render(width: number): string[] {
    const wrap = (text: string): string[] => wrapTextWithAnsi(text, Math.max(1, width - 4)).map(line => `  ${line}`)

    return [
      ...wrap(this.theme.fg('muted', this.above())),
      '',
      ...this.input.render(width),
      '',
      ...this.below().flatMap(wrap),
      ...wrap(this.theme.fg('dim', this.keys)),
    ]
  }

  protected abstract readonly keys: string
  protected abstract above(): string
  protected abstract below(): string[]
}

class PatternInput extends TypedScreen {
  protected readonly keys = 'enter to go on · escape to go back'
  private problem: string | undefined

  constructor(
    theme: Theme,
    private readonly kind: Kind,
    back: () => void,
    done: (pattern: string) => void,
  ) {
    super(theme, back)
    this.input.onSubmit = text => {
      const pattern = text.trim()
      this.problem = this.problemWith(pattern)
      if (pattern !== '' && this.problem === undefined) {
        done(pattern)
      }
    }
  }

  protected above(): string {
    return this.kind.prompt!
  }

  protected below(): string[] {
    return this.problem === undefined ? [] : [this.theme.fg('error', this.problem), '']
  }

  private problemWith(pattern: string): string | undefined {
    if (pattern === anything) {
      return this.kind.guard
        ? 'That is every file there is, and would shut every tool out of all of them.'
        : 'That is everything, which "Normally" decides.'
    }

    if (this.kind === otherTools && (ownKinds.has(pattern) || pattern.startsWith('mcp__'))) {
      return 'That has a place of its own in the list of rules.'
    }

    return this.kind.surface === 'bash' && /&&|[;|]/.test(pattern)
      ? 'Each command of a chain is checked on its own, so this would never match. Add one for each command.'
      : undefined
  }
}

class CommandTest extends TypedScreen {
  protected readonly keys = 'escape to go back'

  constructor(
    private readonly options: RulesViewOptions,
    back: () => void,
  ) {
    super(options.theme, back)
  }

  protected above(): string {
    return 'Only the command rules are tried. Files a command touches are checked as well when it really runs.'
  }

  protected below(): string[] {
    const command = this.input.getValue().trim()
    const result = command === '' ? undefined : this.options.check(command)
    if (result === undefined) {
      return []
    }
    const unsure = !this.options.checksChains && /&&|[;|]/.test(command)

    return [
      paint(this.theme, `${words[result.state].word} — ${this.reason(command, result)}`),
      ...(unsure ? [this.theme.fg('warning', 'Until your first message, a chain is only checked as a whole.')] : []),
      '',
    ]
  }

  private reason(command: string, { command: part, matchedPattern, origin }: PermissionCheckResult): string {
    const subject = part === undefined || part === command ? '' : `because of "${part}", `
    if (matchedPattern?.startsWith('<')) {
      return `${subject}since it runs another command inside, or could not be read`
    }
    if (origin.layer === 'session') {
      return `${subject}as you allowed "${matchedPattern}" for this session`
    }

    return matchedPattern === undefined || matchedPattern === anything
      ? `${subject}as no exception matches`
      : `${subject}by the exception "${matchedPattern}"`
  }
}

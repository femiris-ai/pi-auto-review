import type { ExtensionContext, KeybindingsManager, Theme } from '@earendil-works/pi-coding-agent'
import type { Component } from '@earendil-works/pi-tui'
import { replaceControlCharacters, stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui'

const maxActionLines = 10
const maxAgentNoteLines = 4

export interface Question {
  /** The rule that matched, or that nothing was reviewed */
  header: string
  title: string
  /** The complete action, which the dialog scrolls when it is long */
  action: string
  explanation: string
  /** What the agent wrote alongside the call */
  agentNote: string | undefined
}

export type Answer =
  | { kind: 'approved' }
  | { kind: 'denied'; note?: string }
  /** The user wants the permission system's own prompt */
  | { kind: 'more' }
  | { kind: 'unanswered' }

type Choice = 'approve' | 'deny' | 'instruct' | 'more'

const options: readonly { choice: Choice; label: string; description: string }[] = [
  { choice: 'approve', label: 'Yes, run it once', description: 'Runs this exact action, this one time.' },
  { choice: 'deny', label: 'No', description: 'Does not run. The agent is told you said no.' },
  {
    choice: 'instruct',
    label: 'No, and say what to do instead',
    description: 'Does not run. You type a message, and the agent gets it right away.',
  },
  {
    choice: 'more',
    label: 'More choices…',
    description: 'Opens the normal permission prompt, to allow it for the session or save a rule.',
  },
]

/** Agent and reviewer text could otherwise carry escape sequences that redraw the dialog */
function plain(text: string): string {
  return stripTerminalSequences(text)
    .split('\n')
    .map(line => replaceControlCharacters(line.replaceAll('\t', '  ')))
    .join('\n')
}

function clip(lines: string[], limit: number): string[] {
  return lines.length <= limit
    ? lines
    : [...lines.slice(0, limit - 1), `… ${lines.length - limit + 1} more lines`]
}

export class QuestionDialog implements Component {
  /** Nothing is picked at first, so an Enter meant for the editor cannot answer */
  private selected = -1
  /** First visible line of the action */
  private scroll = 0

  constructor(
    private readonly question: Question,
    private readonly theme: Theme,
    private readonly keybindings: Pick<KeybindingsManager, 'matches'>,
    private readonly requestRender: () => void,
    private readonly done: (choice: Choice) => void,
  ) {}

  invalidate(): void {}

  handleInput(data: string): void {
    const digit = Number(data)
    if (this.keybindings.matches(data, 'tui.select.up')) {
      this.selected = this.selected <= 0 ? options.length - 1 : this.selected - 1
    } else if (this.keybindings.matches(data, 'tui.select.down')) {
      this.selected = (this.selected + 1) % options.length
    } else if (this.keybindings.matches(data, 'tui.select.pageUp')) {
      this.scroll = Math.max(0, this.scroll - maxActionLines)
    } else if (this.keybindings.matches(data, 'tui.select.pageDown')) {
      this.scroll += maxActionLines
    } else if (digit >= 1 && digit <= options.length) {
      this.selected = digit - 1
    } else if (this.keybindings.matches(data, 'tui.select.cancel')) {
      this.done('deny')

      return
    } else if (this.keybindings.matches(data, 'tui.select.confirm')) {
      const option = options[this.selected]
      if (option !== undefined) {
        this.done(option.choice)
      }

      return
    }
    this.requestRender()
  }

  render(width: number): string[] {
    const { question, theme } = this
    const inner = Math.max(1, width - 2)
    const wrap = (text: string, indent = 0): string[] =>
      wrapTextWithAnsi(plain(text), Math.max(1, inner - indent)).map(line => ' '.repeat(indent) + line)
    const section = (heading: string, lines: string[]): string[] => ['', theme.fg('muted', heading), ...lines]
    const border = theme.fg('accent', '─'.repeat(width))

    const action = wrap(question.action, 2)
    this.scroll = Math.min(this.scroll, Math.max(0, action.length - maxActionLines))
    const visible = action.slice(this.scroll, this.scroll + maxActionLines)

    const body = [
      ...wrapTextWithAnsi(` ${plain(question.header)} `, inner).map(line => theme.bg('selectedBg', line)),
      '',
      ...wrap(question.title).map(line => theme.bold(line)),
      '',
      ...visible.map(line => theme.fg('accent', line)),
      ...(visible.length === action.length
        ? []
        : wrap(`Lines ${this.scroll + 1}-${this.scroll + visible.length} of ${action.length} · PgUp/PgDn to read the rest`, 2).map(
            line => theme.fg('dim', line),
          )),
      ...section('Why it was stopped', wrap(question.explanation)),
      ...(question.agentNote === undefined
        ? []
        : section('What the agent said', clip(wrap(question.agentNote), maxAgentNoteLines))),
      '',
      ...options.flatMap((option, index) => {
        const active = index === this.selected
        const prefix = `${active ? '❯' : ' '} ${index + 1}. `
        const indent = visibleWidth(prefix)
        const label = wrap(option.label, indent)
        label[0] = prefix + label[0]!.slice(indent)

        return [
          ...label.map(line => (active ? theme.fg('accent', theme.bold(line)) : line)),
          ...wrap(option.description, indent).map(line => theme.fg('muted', line)),
        ]
      }),
      '',
      ...wrap('↑/↓ or 1-4 to pick · Enter to confirm · Esc for no').map(line => theme.fg('dim', line)),
    ]

    return [border, ...body.map(line => ` ${line}`), border]
  }
}

type Ui = Pick<ExtensionContext, 'mode' | 'ui'>

async function choose(ctx: Ui, question: Question, signal: AbortSignal): Promise<Choice | undefined> {
  if (ctx.mode === 'tui') {
    return ctx.ui.custom<Choice | undefined>(
      (tui, theme, keybindings, done) => {
        signal.addEventListener('abort', () => done(undefined), { once: true })

        return new QuestionDialog(question, theme, keybindings, () => tui.requestRender(), done)
      },
      { blocked: { kind: 'permission', message: 'Permission needed' } },
    )
  }
  // Other hosts draw their own dialogs and cannot show a component
  const text = [
    `[${question.header}] ${question.title}`,
    question.action,
    `Why it was stopped: ${question.explanation}`,
    ...(question.agentNote === undefined ? [] : [`What the agent said: ${question.agentNote}`]),
  ]
  const label = await ctx.ui.select(
    plain(text.join('\n\n')),
    options.map(option => option.label),
    { signal },
  )

  return signal.aborted ? undefined : (options.find(option => option.label === label)?.choice ?? 'deny')
}

/** Asks until the user settles on an answer or `signal` aborts */
export async function askUser(ctx: Ui, question: Question, signal: AbortSignal): Promise<Answer> {
  while (!signal.aborted) {
    const choice = await choose(ctx, question, signal)
    if (choice === 'approve') {
      return { kind: 'approved' }
    }
    if (choice === 'deny') {
      return { kind: 'denied' }
    }
    if (choice === 'more') {
      return { kind: 'more' }
    }
    if (choice === 'instruct') {
      const note = await ctx.ui.input('What should the agent do instead?', 'Esc goes back', { signal })
      if (note !== undefined) {
        return note.trim() === '' ? { kind: 'denied' } : { kind: 'denied', note: note.trim() }
      }
    }
  }

  return { kind: 'unanswered' }
}

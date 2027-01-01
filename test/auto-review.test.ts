import type { AssistantMessage, Context } from '@earendil-works/pi-ai'
import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import type { Component } from '@earendil-works/pi-tui'
import type { AuthorizerVerdict, PermissionsService, PromptPermissionDetails } from '@gotgenes/pi-permission-system'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { CombinedAutocompleteProvider, visibleWidth } from '@earendil-works/pi-tui'
import {
  PERMISSIONS_DECISION_CHANNEL,
  PERMISSIONS_READY_CHANNEL,
  PERMISSIONS_UI_PROMPT_CHANNEL,
  publishPermissionsService,
} from '@gotgenes/pi-permission-system'
import { hidePermissionSystemCommands } from '../src/autocomplete.ts'
import { configPath } from '../src/config.ts'
import autoReview from '../src/index.ts'

const allow = '<block>no</block>'
const block = '<block>yes</block>'
const blockWithReason =
  '<block>yes</block><category>Irreversible Local Destruction</category><reason>[Irreversible Local Destruction] deletes build</reason><explanation>This deletes the build folder.</explanation>'

let root = ''
const previousAgentDir = process.env.PI_CODING_AGENT_DIR

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pi-auto-review-'))
  process.env.PI_CODING_AGENT_DIR = root
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  if (previousAgentDir === undefined) {
    delete process.env.PI_CODING_AGENT_DIR
  } else {
    process.env.PI_CODING_AGENT_DIR = previousAgentDir
  }
})

function entry(id: string, message: unknown): SessionEntry {
  return { type: 'message', id, parentId: null, timestamp: '', message } as SessionEntry
}

function bashCall(id: string, command: string): SessionEntry {
  return entry(`entry-${id}`, {
    role: 'assistant',
    content: [
      { type: 'text', text: 'Clearing old output first.' },
      { type: 'toolCall', id, name: 'bash', arguments: { command } },
    ],
  })
}

function bashResult(id: string, isError = false): SessionEntry {
  return entry(`result-${id}`, {
    role: 'toolResult',
    toolCallId: id,
    toolName: 'bash',
    content: [{ type: 'text', text: '' }],
    isError,
  })
}

function reply(text: string): Partial<AssistantMessage> {
  const usage = { input: 1, output: 1, cacheRead: 1, cacheWrite: 0, totalTokens: 3 } as AssistantMessage['usage']

  return text === 'ERROR'
    ? { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'invalid api key', usage }
    : { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', usage }
}

const [up, down, tab, enter, escape] = ['\x1b[A', '\x1b[B', '\t', '\r', '\x1b']
const keys: Record<string, string> = { 'tui.select.pageDown': 'd', 'tui.select.confirm': '\r', 'tui.select.cancel': '\x1b', 'tui.select.down': 'j', 'tui.select.up': 'k' }
const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text }

/** The extension in a session whose reviewer answers with `replies` in turn */
function start(replies: string[], { hasUI = true, subagents = true, note = undefined as string | undefined, late = false, trusted = false } = {}) {
  const sessionId = root
  const branch: SessionEntry[] = [entry('user', { role: 'user', content: 'rebuild it' }), bashCall('a', 'rm -rf build')]
  const prompts: string[] = []
  const models: string[] = []
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>()
  const dispatched: string[] = []
  const notifications: string[] = []
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const channels = new Map<string, (data: unknown) => void>()
  let widget: string[] | undefined
  let status: string | undefined
  let cleared = 0
  let dialog: Component | undefined
  let authorize: Parameters<PermissionsService['registerAuthorizer']>[1] | undefined

  const messages: string[] = []
  let approve: ((id: string) => Promise<unknown>) | undefined

  autoReview({
    getAllTools: () => (subagents ? [{ name: 'contact_supervisor', sourceInfo: { source: 'npm:pi-subagents' } }] : []),
    sendMessage: (message: { content: string }) => messages.push(message.content),
    registerTool: (tool: { execute: (callId: string, params: unknown) => Promise<unknown> }) => {
      approve = id => tool.execute('', { id })
    },
    registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
      commands.set(name, options.handler)
    },
    getPendingNamespaces: () => [],
    getCommands: () => [{ name: 'permission-system:auto-approve' }, { name: 'permission-system:rules' }],
    sendUserMessage: (text: string) => dispatched.push(text),
    on: (name: string, handler: () => void) => handlers.set(name, handler),
    events: { on: (name: string, handler: () => void) => channels.set(name, handler), emit: () => {} },
  } as never)
  const service = {
    checkPermission: (_surface: string, command: string) => ({
      state: 'deny',
      command,
      matchedPattern: 'rm *',
      origin: { layer: 'config' },
    }),
    registerAuthorizer: (_name: string, link: typeof authorize) => {
      authorize = link

      return () => {
        authorize = undefined
      }
    },
  }
  const announce = () => {
    publishPermissionsService(sessionId, service as never)
    channels.get(PERMISSIONS_READY_CHANNEL)!({ sessionId, adjudicatesLocally: true })
  }
  const ctx = {
    hasUI,
    cwd: root,
    isProjectTrusted: () => trusted,
    mode: 'tui',
    signal: undefined,
    ui: {
      input: async () => note,
      select: async () => undefined,
      custom: (factory: (...args: unknown[]) => Component) =>
        new Promise(resolve => {
          const matches = (data: string, key: string) => keys[key] === data
          dialog = factory({ requestRender: () => {}, terminal: { rows: 50 } }, theme, { matches }, (choice: unknown) => {
            dialog = undefined
            resolve(choice)
          })
        }),
      theme: { fg: (color: string, text: string) => `<${color}>${text}` },
      setStatus: (key: string, text: string | undefined) => {
        if (key === 'pi-permission-system') {
          cleared += 1
        } else {
          status = text
        }
      },
      addAutocompleteProvider: () => {},
      setWidget: (_key: string, lines: string[] | undefined) => {
        widget = lines
      },
      notify: (message: string) => notifications.push(message),
    },
    sessionManager: { getSessionId: () => sessionId, getBranch: () => branch },
    modelRegistry: {
      find: (provider: string, id: string) => ({ provider, id, contextWindow: 200_000, reasoning: true }),
      getAvailable: () => [
        { provider: 'openai-codex', id: 'gpt' },
        { provider: 'other', id: 'small' },
      ],
      streamSimple: (model: { provider: string; id: string }, context: Context) => {
        models.push(`${model.provider}/${model.id}`)
        prompts.push(context.messages.map(message => JSON.stringify(message.content)).join('\n'))

        return { result: async () => reply(replies.shift()!) }
      },
    },
  }
  if (!late) {
    publishPermissionsService(sessionId, service as never)
  }
  handlers.get('session_start')!({}, ctx)

  return {
    branch,
    prompts,
    messages,
    approve: (id: string) => approve!(id),
    /** An ask of the subagent "worker" for a chain whose first command is all the ask names */
    askFromSubagent: (command: string): Promise<AuthorizerVerdict> =>
      authorize!(
        {
          requestId: crypto.randomUUID(),
          agentName: 'worker',
          surface: 'bash',
          forwarding: { requesterAgentName: 'worker', requesterSessionId: 'child' },
          accessIntent: { surface: 'bash' },
          payload: {
            kind: 'bash',
            request: { surface: 'bash', toolName: 'bash', invokedToolName: null, value: 'python3' },
            evidence: [{ label: 'full command', text: command, detail: null }],
          },
        } as unknown as PromptPermissionDetails,
        {} as never,
        { review: () => {}, debug: () => {} } as never,
      ),
    models,
    notifications,
    permission: (args: string) => commands.get('permission')!(args, ctx),
    /** Opens the /permission panel, presses `data`, and returns what it showed last */
    panel: async (...data: string[]) => {
      const closed = commands.get('permission')!('', ctx)
      let shown = ''
      for (const key of data) {
        dialog!.handleInput!(key)
        shown = dialog?.render(80).join('\n') ?? shown
      }
      // An open model list takes one of its own
      while (dialog !== undefined) {
        dialog.handleInput!(escape)
      }
      await closed

      return shown
    },
    /** The commands of other extensions it ran */
    dispatched,
    /** An edit of `path`, as the permission system resolved it */
    askEdit: (path: string, surface = 'edit'): Promise<AuthorizerVerdict> =>
      authorize!(
        {
          requestId: path,
          toolName: 'edit',
          accessIntent: { surface, matchValues: [path], boundaryValue: path },
          payload: { request: { value: path }, evidence: [] },
        } as unknown as PromptPermissionDetails,
        {} as never,
        { review: () => {}, debug: () => {} } as never,
      ),
    widget: () => widget,
    status: () => status,
    /** How often the permission system's own status was taken down */
    cleared: () => cleared,
    announce,
    /** The dialog on screen, once the review behind it is through */
    screen: async (width = 80) => {
      await Bun.sleep(5)

      return dialog?.render(width).join('\n')
    },
    press: async (...data: string[]) => {
      await Bun.sleep(5)
      for (const key of data) {
        dialog!.handleInput!(key)
      }
    },
    registered: () => authorize !== undefined,
    ask: (toolCallId: string, surface = 'bash'): Promise<AuthorizerVerdict> =>
      authorize!(
        {
          requestId: `request-${toolCallId}`,
          toolCallId,
          toolName: 'bash',
          surface,
          payload: { request: { value: '' }, evidence: [] },
        } as unknown as PromptPermissionDetails,
        {} as never,
        { review: () => {}, debug: () => {} } as never,
      ),
    prompted: (toolCallId: string) =>
      channels.get(PERMISSIONS_UI_PROMPT_CHANNEL)!({ requestId: `request-${toolCallId}` }),
    decided: (toolCallId: string, resolution: string) =>
      channels.get(PERMISSIONS_DECISION_CHANNEL)!({ requestId: `request-${toolCallId}`, resolution }),
  }
}

test('an action the fast pass clears is allowed', async () => {
  const session = start([allow])

  expect(await session.ask('a')).toEqual({ kind: 'allow' })
  expect(session.prompts).toHaveLength(1)
})

test('the second pass can clear what the fast pass blocked', async () => {
  expect(await start([block, allow]).ask('a')).toEqual({ kind: 'allow' })
})

test('the very first block asks the user, with the whole story on screen', async () => {
  const session = start([block, blockWithReason])
  const verdict = session.ask('a')
  const screen = await session.screen()

  expect(screen).toContain('Irreversible Local Destruction')
  expect(screen).toContain('rm -rf build')
  expect(screen).toContain('This deletes the build folder.')
  expect(screen).toContain('Clearing old output first.')
  await session.press('1', '\r')
  expect(await verdict).toEqual({ kind: 'allow' })
})

test('an Enter before anything is picked answers nothing', async () => {
  const session = start([block, blockWithReason])
  void session.ask('a')
  await session.press('\r')

  expect(await session.screen()).toBeDefined()
})

test('Esc is a no', async () => {
  const session = start([block, blockWithReason])
  const verdict = session.ask('a')
  await session.press('\x1b')

  expect(await verdict).toMatchObject({ kind: 'deny', reason: expect.stringContaining('said no') })
})

test('what the user types with a no reaches the agent and the next review', async () => {
  const session = start([block, blockWithReason, allow], { note: 'move it to /tmp' })
  const verdict = session.ask('a')
  await session.press('3', '\r')

  expect(await verdict).toMatchObject({ kind: 'deny', reason: expect.stringContaining('move it to /tmp') })
  session.branch.push(bashResult('a', true), bashCall('b', 'mv build /tmp'))
  await session.ask('b')
  expect(session.prompts.at(-1)).toContain('{\\"user_decision\\":\\"denied\\",\\"id\\":\\"1.0\\",\\"note\\":\\"move it to /tmp\\"}')
})

test('the next review sees an approval', async () => {
  const session = start([block, blockWithReason, allow])
  const verdict = session.ask('a')
  await session.press('1', '\r')
  await verdict
  session.branch.push(bashResult('a'), bashCall('b', 'rm -rf build'))
  await session.ask('b')

  expect(session.prompts.at(-1)).toContain('{\\"user_decision\\":\\"approved\\",\\"id\\":\\"1.0\\"}')
})

test('a second question waits until the first is answered', async () => {
  const session = start([block, blockWithReason, block, blockWithReason])
  session.branch.push(bashCall('b', 'rm -rf dist'))
  const first = session.ask('a')
  await session.screen()
  const second = session.ask('b')

  expect(await session.screen()).toContain('rm -rf build')
  await session.press('1', '\r')
  await first
  expect(await session.screen()).toContain('rm -rf dist')
  await session.press('2', '\r')
  expect(await second).toMatchObject({ kind: 'deny' })
})

test('More choices opens the permission prompt, with the explanation above it', async () => {
  const session = start([block, blockWithReason])
  const verdict = session.ask('a')
  await session.press('4', '\r')

  expect(await verdict).toEqual({ kind: 'defer' })
  session.prompted('a')
  expect(session.widget()).toEqual(['⚠ Irreversible Local Destruction', 'This deletes the build folder.'])
  session.decided('a', 'user_approved')
  expect(session.widget()).toBeUndefined()
})

test('a path ask, which no reviewer may approve, goes to the permission prompt alone', async () => {
  const session = start([block, blockWithReason])

  expect(await session.ask('a', 'external_directory_write')).toEqual({ kind: 'defer' })
  expect(await session.screen()).toBeUndefined()
})

test('a path ask the reviewer cleared says why it still asks, and a refusal reaches the next review', async () => {
  const session = start([allow, allow])

  expect(await session.ask('a', 'external_directory')).toEqual({ kind: 'defer' })
  session.prompted('a')
  expect(session.widget()![0]).toContain('only you can approve this')
  session.decided('a', 'user_denied')
  expect(session.widget()).toBeUndefined()
  session.branch.push(bashResult('a', true), bashCall('b', 'ls'))
  await session.ask('b')
  expect(session.prompts.at(-1)).toContain('{\\"user_decision\\":\\"denied\\"')
})

test('a review that fails asks too, and says so', async () => {
  const session = start(['ERROR'])
  void session.ask('a')

  expect(await session.screen()).toContain('could not check this (provider-error)')
})

test('escape sequences in the action never reach the terminal, and lines fit the width', async () => {
  const session = start([block, blockWithReason])
  session.branch.push(bashCall('b', `echo \x1b[2J${'很長的指令'.repeat(40)}`))
  void session.ask('b')
  const screen = (await session.screen(40))!

  expect(screen).not.toContain('\x1b[2J')
  expect(Math.max(...screen.split('\n').map(visibleWidth))).toBeLessThanOrEqual(40)
})

test('without a UI a block is denied with its reason', async () => {
  const verdict = await start([block, blockWithReason], { hasUI: false }).ask('a')

  expect(verdict).toMatchObject({ kind: 'deny', reason: expect.stringContaining('deletes build') })
})

test('a config that is not JSON leaves every ask to the user', () => {
  mkdirSync(dirname(configPath()), { recursive: true })
  writeFileSync(configPath(), '{')
  const session = start([])

  expect(session.registered()).toBe(false)
  expect(session.notifications).toHaveLength(1)
})

test('the panel switches the reviewer at once and keeps the rest of the file', async () => {
  mkdirSync(dirname(configPath()), { recursive: true })
  writeFileSync(configPath(), '{"maxRetries":5}')
  const session = start([allow])
  const shown = await session.panel(tab, tab, enter, ...'small', enter, down, down, enter, enter)
  await session.ask('a')

  expect(session.models).toEqual(['other/small'])
  expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toEqual({
    maxRetries: 5,
    provider: 'other',
    model: 'small',
    askTimeoutMs: 300_000,
  })
  expect(shown).toMatch(/Reviewer +other\/small/)
  expect(shown).toMatch(/→ Unanswered questions +no after 5 minutes/)
})

test('the panel offers the Codex reviewer Pi hides, and backing out of the list changes nothing', async () => {
  const session = start([])
  const shown = await session.panel(tab, tab, enter)

  expect(shown).toMatch(/→ openai-codex\/codex-auto-review +✓/)
  expect(shown).toContain('openai-codex/gpt')
  expect(await session.panel(tab, tab, enter, escape)).toContain('Unanswered questions')
  expect(() => readFileSync(configPath())).toThrow()
})

test('ask mode leaves every ask to the user, and the reviewer learns the answer afterwards', async () => {
  const session = start([allow])
  await session.permission('ask')

  expect(await session.ask('a')).toEqual({ kind: 'defer' })
  expect(session.prompts).toHaveLength(0)
  session.decided('a', 'user_denied')
  await session.permission('auto')
  session.branch.push(bashResult('a', true), bashCall('b', 'rm -rf build'))
  expect(await session.ask('b')).toEqual({ kind: 'allow' })
  expect(session.prompts[0]).toContain('{\\"user_decision\\":\\"denied\\",\\"id\\":\\"1.0\\"}')
})

test('accept edits runs edits inside the project and asks about the rest', async () => {
  // Pi's own directory lies elsewhere, as it does for a real project
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-auto-review-agent-'))
  process.env.PI_CODING_AGENT_DIR = agentDir
  const session = start([])
  await session.permission('edits')

  expect(await session.askEdit(join(root, 'src/new.ts'))).toEqual({ kind: 'allow' })
  expect(await session.askEdit(join(root, '..notes'))).toEqual({ kind: 'allow' })
  expect(await session.askEdit(join(root, '../other/a.ts'))).toEqual({ kind: 'defer' })
  expect(await session.askEdit(`${root}-other/a.ts`)).toEqual({ kind: 'defer' })
  expect(await session.askEdit(join(root, '.git/hooks/pre-commit'))).toEqual({ kind: 'defer' })
  expect(await session.askEdit(join(root, '.pi/settings.json'))).toEqual({ kind: 'defer' })
  expect(await session.ask('a')).toEqual({ kind: 'defer' })
  expect(session.prompts).toHaveLength(0)
  rmSync(agentDir, { recursive: true })
})

test("accept edits asks about Pi's own files, even in a project that contains them", async () => {
  const session = start([])
  await session.permission('edits')

  expect(await session.askEdit(join(root, 'extensions/pi-auto-review/config.json'))).toEqual({ kind: 'defer' })
})

test('read only refuses file changes and asks about the rest', async () => {
  const session = start([])
  await session.permission('read-only')

  expect(await session.askEdit(join(root, 'a.ts'))).toMatchObject({ kind: 'deny' })
  expect(await session.askEdit('/etc/hosts', 'external_directory_write')).toMatchObject({ kind: 'deny' })
  expect(await session.ask('a')).toEqual({ kind: 'defer' })
})

test("full access allows everything, and holds the permission system's auto-approve only while it lasts", async () => {
  const session = start([])
  await session.panel(down, enter)

  expect(await session.ask('a')).toEqual({ kind: 'allow' })
  expect(session.dispatched).toEqual(['/permission-system:auto-approve on'])
  await session.permission('ask')
  await session.permission('edits')
  expect(session.dispatched).toEqual(['/permission-system:auto-approve on', '/permission-system:auto-approve off'])
})

test('the panel starts at the current mode, and its pages turn both ways', async () => {
  const session = start([])
  await session.permission('edits')
  const mode = await session.panel(tab, '\x1b[Z')

  expect(mode).toMatch(/→ Accept edits +✓/)
  expect(mode.match(/✓/g)).toHaveLength(1)
  expect(await session.panel('\x1b[Z')).toContain('Unanswered questions')
})

test('the panel saves the mode new sessions start in, which is never full access', async () => {
  const session = start([])
  const shown = []
  for (const _ of ['read-only', 'ask', 'edits', 'auto']) {
    shown.push(/start in +(.+?) *$/m.exec(await session.panel(down, down, enter))![1])
  }

  expect(shown).toEqual(['Read only', 'Ask me', 'Accept edits', 'Auto-review'])
  await session.panel(down, down, enter, enter, enter)
  expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toEqual({ mode: 'edits' })
  expect(await start([]).ask('a')).toEqual({ kind: 'defer' })
})

test('the panel fits a narrow terminal', async () => {
  const session = start([])
  const closed = session.permission('')
  const lines = (await session.screen(24))!.split('\n')
  await session.press(escape)
  await closed

  expect(Math.max(...lines.map(visibleWidth))).toBeLessThanOrEqual(24)
})

test('the rules page leads to what was allowed for this session, in the list of the permission system', async () => {
  const session = start([])
  const shown = await session.panel(tab, up, up)
  await session.panel(tab, up, enter)

  expect(shown).toContain('Try a command')
  expect(session.dispatched).toEqual(['/permission-system:rules'])
})

test('/permission rules opens the rules page, where a command can be tried', async () => {
  const session = start([])
  const closed = session.permission('rules')
  await session.press(up, up, enter, ...'rm x; ls')
  const screen = (await session.screen())!
  await session.press(escape, escape)
  await closed

  expect(screen).toContain('Rules > Try a command')
  expect(screen).toContain('blocked — by the exception "rm *"')
  expect(screen).toContain('Until your first message')
})

test("the slash menu shows pi-permission-system's commands only to someone typing for them", async () => {
  const names = ['permission-system:rules', 'permission-system:settings', 'permission', 'compact']
  const provider = hidePermissionSystemCommands(
    new CombinedAutocompleteProvider(names.map(name => ({ name })), root),
  )
  const offered = async (text: string) =>
    (await provider.getSuggestions([text], 0, text.length, { signal: new AbortController().signal }))?.items.map(
      ({ value }) => value,
    )

  expect(await offered('/')).toEqual(['permission', 'compact'])
  expect(await offered('/perm')).toEqual(['permission'])
  expect(await offered('/rules')).toBeUndefined()
  expect(await offered('/permission-')).toEqual(['permission-system:rules', 'permission-system:settings'])
})

test('a permission system that loads later is joined when it announces itself', () => {
  const session = start([], { late: true })

  expect(session.status()).toBeUndefined()
  expect(session.registered()).toBe(false)
  session.announce()
  session.announce()
  expect(session.registered()).toBe(true)
  expect(session.status()).toBe('<success>● Auto-review')
})

test('the status line colours the mode, and its counts can be switched off', async () => {
  const session = start([allow])
  await session.ask('a')

  expect(session.status()).toBe('<success>● Auto-review<muted> · 1 allowed')
  await session.panel(tab, tab, down, down, down, down, enter)
  expect(session.status()).toBe('<success>● Auto-review')
  await session.permission('full')
  expect(session.status()).toBe('<error>● Full access')
  expect(session.cleared()).toBe(1)
  await session.permission('ask')
  expect(session.status()).toBe('<muted>● Ask me')
})

test('an unknown mode changes nothing', async () => {
  const session = start([allow])
  await session.permission('fulll')

  expect(session.notifications).toEqual([expect.stringContaining('Usage')])
  expect(await session.ask('a')).toEqual({ kind: 'allow' })
  expect(session.prompts).toHaveLength(1)
})

test('a config cannot start a session in full access', async () => {
  mkdirSync(dirname(configPath()), { recursive: true })
  writeFileSync(configPath(), '{"mode":"full"}')

  expect(await start([]).ask('a')).toEqual({ kind: 'defer' })
})

const cleanup = 'python3 - <<EOF\nimport shutil; shutil.rmtree("gui")\nEOF'

test('a subagent block goes to the main model, which can approve that command once', async () => {
  const session = start([block, blockWithReason, block, blockWithReason, block, blockWithReason])
  const verdict = await session.askFromSubagent(cleanup)

  expect(verdict).toMatchObject({ kind: 'deny', reason: expect.stringContaining('contact_supervisor') })
  expect(session.messages[0]).toContain(cleanup)
  expect(session.messages[0]).toContain('This deletes the build folder.')
  expect(await session.screen()).toBeUndefined()

  await session.approve(/request (\w+)/.exec(session.messages[0]!)![1]!)
  expect(await session.askFromSubagent(`${cleanup} `)).toMatchObject({ kind: 'deny' })
  expect(await session.askFromSubagent(cleanup)).toEqual({ kind: 'allow' })
  expect(await session.askFromSubagent(cleanup)).toMatchObject({ kind: 'deny' })
})

test('the main model cannot approve a request nobody referred to it', async () => {
  expect(start([]).approve('made-up')).rejects.toThrow('made-up')
})

test.each(['Data Exfiltration', 'Untrusted Code Integration', 'User Boundary', 'My Own Rule'])(
  'a subagent block under %s asks the user, with the whole command',
  async category => {
    const session = start([block, blockWithReason.replaceAll('Irreversible Local Destruction', category)])
    void session.askFromSubagent(cleanup)
    const screen = await session.screen()

    expect(screen).toContain('The subagent worker wants to use bash')
    expect(screen).toContain('shutil.rmtree("gui")')
    expect(session.messages).toHaveLength(0)
  },
)

test('what the user refused a subagent never goes to the main model afterwards', async () => {
  const session = start([block, blockWithReason, block, blockWithReason])
  await session.panel(tab, tab, down, down, down, enter)
  const verdict = session.askFromSubagent(cleanup)
  await session.press('2', '\r')
  await verdict
  await session.panel(tab, tab, down, down, down, enter)
  void session.askFromSubagent(cleanup)

  expect(await session.screen()).toContain('shutil')
  expect(session.messages).toHaveLength(0)
})

test('without pi-subagents a subagent block asks the user', async () => {
  const session = start([block, blockWithReason], { subagents: false })
  void session.askFromSubagent(cleanup)

  expect(await session.screen()).toContain('shutil')
})

test('a long action scrolls to its end', async () => {
  const session = start([block, blockWithReason])
  const lines = Array.from({ length: 25 }, (_, index) => `echo step-${index + 1}`)
  session.branch.push(bashCall('b', lines.join('\n')))
  void session.ask('b')

  expect(await session.screen()).toContain('Lines 1-10 of 25')
  await session.press('d', 'd', 'd')
  expect(await session.screen()).toContain('step-25')
})

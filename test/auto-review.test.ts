import type { AssistantMessage, Context } from '@earendil-works/pi-ai'
import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import type { Component } from '@earendil-works/pi-tui'
import type { AuthorizerVerdict, PermissionsService, PromptPermissionDetails } from '@gotgenes/pi-permission-system'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { visibleWidth } from '@earendil-works/pi-tui'
import {
  PERMISSIONS_DECISION_CHANNEL,
  PERMISSIONS_READY_CHANNEL,
  PERMISSIONS_UI_PROMPT_CHANNEL,
  publishPermissionsService,
} from '@gotgenes/pi-permission-system'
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

const keys: Record<string, string> = { 'tui.select.pageDown': 'd', 'tui.select.confirm': '\r', 'tui.select.cancel': '\x1b', 'tui.select.down': 'j', 'tui.select.up': 'k' }
const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text }

/** The extension in a session whose reviewer answers with `replies` in turn */
function start(replies: string[], { hasUI = true, subagents = true, note = undefined as string | undefined } = {}) {
  const sessionId = root
  const branch: SessionEntry[] = [entry('user', { role: 'user', content: 'rebuild it' }), bashCall('a', 'rm -rf build')]
  const prompts: string[] = []
  const models: string[] = []
  const picks: (string | undefined)[] = []
  const menus: string[][] = []
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>()
  const dispatched: string[] = []
  const notifications: string[] = []
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const channels = new Map<string, (data: unknown) => void>()
  let widget: string[] | undefined
  let dialog: Component | undefined
  let authorize: Parameters<PermissionsService['registerAuthorizer']>[1] | undefined

  const messages: string[] = []
  let approve: ((id: string) => Promise<unknown>) | undefined

  autoReview({
    getAllTools: () => (subagents ? [{ name: 'contact_supervisor' }] : []),
    sendMessage: (message: { content: string }) => messages.push(message.content),
    registerTool: (tool: { execute: (callId: string, params: unknown) => Promise<unknown> }) => {
      approve = id => tool.execute('', { id })
    },
    registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
      commands.set(name, options.handler)
    },
    getCommands: () => [{ name: 'permission-system:auto-approve' }, { name: 'permission-system:rules' }],
    sendUserMessage: (text: string) => dispatched.push(text),
    on: (name: string, handler: () => void) => handlers.set(name, handler),
    events: { on: (name: string, handler: () => void) => channels.set(name, handler), emit: () => {} },
  } as never)
  publishPermissionsService(sessionId, {
    registerAuthorizer: (_name: string, link: typeof authorize) => {
      authorize = link

      return () => {
        authorize = undefined
      }
    },
  } as never)
  const ctx = {
    hasUI,
    cwd: root,
    mode: 'tui',
    signal: undefined,
    ui: {
      input: async () => note,
      select: async (_title: string, options: string[]) => {
        menus.push(options)
        const wanted = picks.shift()

        return wanted === undefined ? undefined : options.find(option => option.startsWith(wanted))
      },
      custom: (factory: (...args: unknown[]) => Component) =>
        new Promise(resolve => {
          const matches = (data: string, key: string) => keys[key] === data
          dialog = factory({ requestRender: () => {} }, theme, { matches }, (choice: unknown) => {
            dialog = undefined
            resolve(choice)
          })
        }),
      setStatus: () => {},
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
  handlers.get('session_start')!({}, ctx)
  channels.get(PERMISSIONS_READY_CHANNEL)!({ sessionId, adjudicatesLocally: true })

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
    menus,
    notifications,
    /** Runs /auto-review, picking the option that starts with each text, then Esc */
    command: (...choices: (string | undefined)[]) => {
      picks.push(...choices)

      return commands.get('auto-review')!('', ctx)
    },
    /** Runs /permission with `args`, picking like `command` */
    permission: (args: string, ...choices: (string | undefined)[]) => {
      picks.push(...choices)

      return commands.get('permission')!(args, ctx)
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

test('/auto-review switches the reviewer at once and keeps the rest of the file', async () => {
  mkdirSync(dirname(configPath()), { recursive: true })
  writeFileSync(configPath(), '{"maxRetries":5}')
  const session = start([allow])
  await session.command('Reviewer', 'other', 'small', 'Unanswered', '5 minutes')
  await session.ask('a')

  expect(session.models).toEqual(['other/small'])
  expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toEqual({
    maxRetries: 5,
    provider: 'other',
    model: 'small',
    askTimeoutMs: 300_000,
  })
  expect(session.menus.at(-1)).toContain('Unanswered questions: no after 5 minutes')
})

test('/auto-review offers the Codex reviewer Pi hides, and backing out changes nothing', async () => {
  const session = start([])
  await session.command('Reviewer', 'openai-codex', undefined)

  expect(session.menus[2]).toEqual(['codex-auto-review ✓', 'gpt'])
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
  await session.permission('', 'Full access')

  expect(await session.ask('a')).toEqual({ kind: 'allow' })
  expect(session.dispatched).toEqual(['/permission-system:auto-approve on'])
  await session.permission('ask')
  await session.permission('edits')
  expect(session.dispatched).toEqual(['/permission-system:auto-approve on', '/permission-system:auto-approve off'])
})

test('/permission marks the current mode, reaches the reviewer settings and saves the start mode', async () => {
  const session = start([])
  await session.permission('', 'New sessions', 'Accept edits', 'Reviewer', undefined, undefined)

  expect(session.menus[0]!.filter(option => option.endsWith('✓'))).toEqual([expect.stringContaining('Auto-review')])
  expect(session.menus[1]).not.toContain('Full access')
  expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toEqual({ mode: 'edits' })
  expect(await start([]).ask('a')).toEqual({ kind: 'defer' })
})

test('/permission rules opens the rules of the permission system', async () => {
  const session = start([])
  await session.permission('rules')
  await session.permission('', 'Rules')

  expect(session.dispatched).toEqual(['/permission-system:rules', '/permission-system:rules'])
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
  await session.command('Subagent', 'Ask me')
  const verdict = session.askFromSubagent(cleanup)
  await session.press('2', '\r')
  await verdict
  await session.command('Subagent', 'Ask the main')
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

import type { RuleFile } from '../src/rules.ts'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileForNewRule, normally, overriddenBy, readRules, removeRule, ruleFiles, setRule } from '../src/rules.ts'
import { knownNames } from '../src/known-names.ts'
import { RulesView } from '../src/rules-view.ts'

const [up, down, enter, escape] = ['\x1b[A', '\x1b[B', '\r', '\x1b']
let root = ''
let files: RuleFile[] = []
const previousAgentDir = process.env.PI_CODING_AGENT_DIR

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pi-rules-'))
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent')
  files = ruleFiles(join(root, 'project'), true)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  if (previousAgentDir === undefined) {
    delete process.env.PI_CODING_AGENT_DIR
  } else {
    process.env.PI_CODING_AGENT_DIR = previousAgentDir
  }
})

function write(index: number, text: string): void {
  mkdirSync(dirname(files[index]!.path), { recursive: true })
  writeFileSync(files[index]!.path, text)
}

const text = (index: number): string => readFileSync(files[index]!.path, 'utf8')
const permission = (index: number): unknown => JSON.parse(text(index)).permission
const keysOf = (index: number, surface: string): string[] =>
  Object.keys((permission(index) as Record<string, object>)[surface]!)

const github = { name: 'mcp__my_github', aliases: ['my-github'], description: 'Code hosting' }
const pi = {
  getPendingNamespaces: () => [{ namespace: { name: 'mcp__slow', aliases: ['slow'] } }, { namespace: { name: 'lab' } }],
  getAllTools: () => [
    { name: 'read', description: '', sourceInfo: { source: 'builtin' } },
    { name: 'todo', description: 'Keeps a list', sourceInfo: { source: 'npm:@juicesharp/rpiv-todo' } },
    { name: 'lsp_rename', description: '', sourceInfo: { source: 'git:github.com/someone/pi-lsp' } },
    { name: 'exec_command', description: '', sourceInfo: { source: 'npm:codex' } },
    { name: 'mcp__my_github__search', namespace: github, description: 'Finds \x1b[2Jcode\nand more' },
    { name: 'mcp__my_github__push', namespace: github, description: 'Pushes' },
    { name: 'mcp__my_github__old', namespace: github, description: '', exposure: 'hidden' },
  ],
  getCommands: () => [
    { name: 'skill:writing', source: 'skill', description: 'Writes' },
    { name: 'permission', source: 'extension' },
  ],
}

/** The rules page, pressed through and read as plain text */
function open() {
  const errors: string[] = []
  let closed = false
  const theme = { fg: (_: string, line: string) => line, bold: (line: string) => line }
  const view = new RulesView({
    files,
    names: knownNames(pi as never),
    check: () => undefined,
    checksChains: true,
    asks: 'Asks you.',
    theme: theme as never,
    height: 60,
    onError: message => errors.push(message),
    showSessionRules: () => {},
    close: () => {
      closed = true
    },
  })

  return {
    errors,
    closed: () => closed,
    titles: () => view.titles,
    press(...data: string[]) {
      for (const key of data) {
        view.handleInput(key)
      }

      return view.render(100).join('\n')
    },
  }
}

test('an untrusted project has no say, and no file to write to', () => {
  expect(ruleFiles(root, false).map(({ scope }) => scope)).toEqual(['global', 'global'])
})

test('a change keeps comments, other settings and the reason of a block', () => {
  write(0, `{
  // who reviews
  "authorizerChain": ["auto-review"],
  "permission": {
    "bash": {
      "*": "ask", // careful
      "npm *": { "action": "deny", "reason": "Use pnpm" }
    }
  }
}
`)
  setRule(files[0]!, 'bash', 'npm *', 'deny')
  setRule(files[0]!, 'bash', '*', 'allow')

  expect(text(0)).toContain('// who reviews')
  expect(text(0)).toContain('"*": "allow", // careful')
  expect(text(0)).toContain('"reason": "Use pnpm"')
})

test('a new rule goes before the narrower ones it covers, and after the wider', () => {
  write(0, '{"permission":{"bash":{"*":"ask","git status":"allow","ls *":"allow"}}}')
  setRule(files[0]!, 'bash', 'git *', 'deny')
  setRule(files[0]!, 'bash', 'git push *', 'ask')

  expect(keysOf(0, 'bash')).toEqual(['*', 'git *', 'git status', 'ls *', 'git push *'])
  const rules = readRules(files)
  expect(rules.map(rule => overriddenBy(rules, rule)?.pattern)).toEqual(Array(5).fill(undefined))
})

test('a single action grows into a list when it gets an exception, and what is normal stays first', () => {
  write(0, '{"permission":{"bash":"ask","read":{"*.env":"deny"}}}')
  setRule(files[0]!, 'bash', 'git status', 'allow')
  setRule(files[0]!, 'read', '*', 'allow')

  expect(permission(0)).toEqual({ bash: { '*': 'ask', 'git status': 'allow' }, read: { '*': 'allow', '*.env': 'deny' } })
  expect(keysOf(0, 'read')).toEqual(['*', '*.env'])
})

test('the last exception takes its surface with it', () => {
  setRule(files[3]!, 'bash', 'git status', 'allow')
  removeRule(readRules(files)[0]!)

  expect(permission(3)).toEqual({})
})

test('a later file has the last word, and says which rule it overrides', () => {
  write(0, '{"permission":{"*":"ask","bash":{"git status":"allow"}}}')
  write(3, '{"permission":{"bash":{"*":"deny"}}}')
  const rules = readRules(files)

  expect(normally(rules, 'bash').action).toBe('deny')
  expect(normally(rules, 'read')).toEqual({ action: 'ask', rule: undefined })
  expect(overriddenBy(rules, rules[1]!)?.file).toBe(files[3]!)
})

test.each([
  ['git *', 'git', true],
  ['git *', 'github', false],
  ['a.b', 'axb', false],
  ['~/dev/*', `${homedir()}/dev/x/*`, true],
  ['git ?', 'git *', false],
])('%s covers %s: %p', (wide, narrow, covered) => {
  write(0, JSON.stringify({ permission: { bash: { [narrow]: 'allow', [wide]: 'ask' } } }))
  const rules = readRules(files)

  expect(overriddenBy(rules, rules[0]!) !== undefined).toBe(covered)
})

test('a new rule goes where the rules already there do not undo it', () => {
  write(0, '{"permission":{"bash":{"ls":"allow"}}}')
  write(1, '{"permission":{"bash":{"*":"ask"}}}')
  const rules = readRules(files)

  expect(fileForNewRule(files, rules, 'global', 'bash', 'git *')).toBe(files[1]!)
  expect(fileForNewRule(files, rules, 'global', 'bash', '*')).toBe(files[0]!)
  expect(fileForNewRule(files, rules, 'global', 'mcp', 'x')).toBe(files[0]!)
  expect(fileForNewRule(files, rules, 'project', 'bash', 'git *')).toBe(files[3]!)
})

test('the page says in plain words what each kind of action does', () => {
  write(0, '{"permission":{"*":"ask","read":"allow","bash":{"*":"ask","rm *":"deny"},"my_tool":"deny"}}')
  const shown = open().press()

  expect(shown).toMatch(/→ Run commands +asks · 1 exception/)
  expect(shown).toMatch(/Read files +runs/)
  expect(shown).toMatch(/Protected files +none/)
  expect(shown).toMatch(/Use other tools +asks · 1 exception/)
  expect(shown).not.toContain('Outside: reading')
})

test('an exception is added for this project, changed and removed again', () => {
  write(0, '{"permission":{"bash":"ask"}}')
  const page = open()
  page.press(enter, down, enter, ...'git push *')
  expect(page.press(enter)).toContain('Only in this project')
  page.press(down, enter)
  expect(page.titles()).toEqual(['Rules', 'Run commands', 'New exception', 'git push *', 'this project'])
  const added = page.press(down, down, enter)

  expect(added).toMatch(/→ git push \* +blocked · this project/)
  expect(permission(3)).toEqual({ bash: { 'git push *': 'deny' } })
  expect(permission(0)).toEqual({ bash: 'ask' })

  // Opens on the current answer
  expect(page.press(enter)).toMatch(/→ Block it +✓/)
  expect(page.press(up, up, enter)).toMatch(/→ git push \* +runs/)
  expect(page.press(enter, up, enter)).not.toContain('git push')
  expect(permission(3)).toEqual({})
  expect(page.press(escape)).toMatch(/→ Run commands +asks$/m)
  page.press(escape)
  expect(page.closed()).toBe(true)
})

test('a pattern that could never match is explained instead of saved', () => {
  const page = open()

  expect(page.press(enter, down, enter, ...'cd x && ls', enter)).toContain('Each command of a chain')
  expect(page.titles()).toHaveLength(3)
  expect(files.some(({ path }) => existsSync(path))).toBe(false)
})

const mcp = Array<string>(9).fill(down)
const protectedFiles = Array<string>(8).fill(down)

test('MCP servers and their tools are picked from a list', () => {
  const page = open()
  const servers = page.press(...mcp, enter, down, enter)

  expect(servers).toMatch(/→ my-github +2 tools/)
  expect(servers).toMatch(/slow +connecting/)
  expect(servers).not.toContain('lab')
  const tools = page.press(enter, down)
  expect(tools).toContain('Finds code')
  expect(tools).not.toMatch(/old|and more|\x1b\[2J/)
  expect(page.press(enter, enter, enter)).toMatch(/→ my-github: search +runs/)
  // The whole server comes before its tools, so the tool keeps its own answer
  expect(page.press(down, enter, enter, enter, enter, down, down, enter)).toMatch(/→ my-github: all tools +blocked/)
  expect(permission(0)).toEqual({ mcp: { 'mcp__my_github__*': 'deny', mcp__my_github__search: 'allow' } })
  expect(keysOf(0, 'mcp')).toEqual(['mcp__my_github__*', 'mcp__my_github__search'])
  expect(page.titles()).toEqual(['Rules', 'Use MCP tools'])
})

test('other tools are picked from a list, each a rule of its own', () => {
  write(0, '{"shellTools":{"exec_command":{}},"permission":{"*":"ask","bash":"ask"}}')
  const page = open()
  const tools = page.press(...mcp, down, down, enter, down, enter)

  expect(tools).toMatch(/→ lsp_rename +pi-lsp/)
  expect(tools).toMatch(/todo +@juicesharp\/rpiv-todo/)
  // They have rows of their own, or go by the rules for commands
  expect(tools).not.toMatch(/ read |exec_command|mcp__/)
  expect(page.press(...'todo', enter, enter, enter)).toMatch(/→ todo +runs/)
  page.press(down, enter, enter, enter, down, down, enter)
  expect(permission(0)).toEqual({ '*': 'ask', bash: 'ask', todo: 'allow', lsp_rename: 'deny' })

  // A wider one typed later goes before it
  page.press(down, enter, up, enter, ...'lsp_*', enter, enter, enter)
  expect(Object.keys(permission(0) as object)).toEqual(['*', 'bash', 'todo', 'lsp_*', 'lsp_rename'])
  expect(page.press()).toMatch(/lsp_rename +blocked/)
  expect(page.press(enter, up, enter)).not.toContain('lsp_*')
  page.press(enter, down, enter)
  expect(page.press(escape)).toMatch(/Use other tools +blocked · 2 exceptions/)
})

test('a tool with a row of its own cannot be added under other tools', () => {
  const page = open()

  expect(page.press(...mcp, down, down, enter, down, enter, up, enter, ...'bash', enter)).toContain('a place of its own')
})

test('a list can be searched, and a name that is not on it typed', () => {
  const page = open()

  expect(page.press(...mcp, down, enter, down, enter, ...'writ')).not.toContain('Type a name')
  page.press(enter, enter, down, down, enter)
  expect(permission(0)).toEqual({ skill: { writing: 'deny' } })
  page.press(down, enter, down, enter, ...'test-*', enter)
  expect(page.titles().at(-1)).toBe('test-*')
})

test('protected files offer no way to shut out every file, but one to take it back', () => {
  const page = open()
  expect(page.press(...protectedFiles, enter)).toMatch(/→ Protect files…/)
  expect(page.press(enter, '*', enter)).toContain('every tool out of all of them')
  page.press('\x15', ...'*.env', enter, enter, down, down, enter, escape)
  expect(permission(0)).toEqual({ path: { '*.env': 'deny' } })
  expect(page.press()).toMatch(/→ Protected files +1 rule$/m)

  write(0, '{"permission":{"path":{"*":"deny","*.env":"deny"}}}')
  const locked = open()
  expect(locked.press()).toMatch(/Protected files +blocked · 1 exception/)
  expect(locked.press(...protectedFiles, enter)).toMatch(/→ Every file +blocked/)
  locked.press(enter, down, enter)
  expect(permission(0)).toEqual({ path: { '*.env': 'deny' } })
})

test('files outside the project say that only the user can answer', () => {
  const page = open()

  expect(page.press(...Array<string>(7).fill(down), enter)).toContain('The reviewer may not decide about these')
  expect(page.press(escape, up, enter)).not.toContain('The reviewer may not')
})

test('a file that cannot be read is reported and left alone', () => {
  write(0, '{"permission": {')
  const page = open()
  page.press(enter, enter, enter)

  expect(page.errors[0]).toContain('config.json is not valid JSON')
  expect(text(0)).toBe('{"permission": {')
})

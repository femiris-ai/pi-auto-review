import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { applyEdits, modify, parse, printParseErrorCode } from 'jsonc-parser'

export type Action = 'allow' | 'ask' | 'deny'
export type Scope = 'global' | 'project'

/** One of pi-permission-system's config files; a later file's rules come after an earlier one's */
export interface RuleFile {
  path: string
  scope: Scope
}

export interface Rule {
  file: RuleFile
  /** What the rule is about: a tool, or one of the permission system's own names such as `external_directory` */
  surface: string
  pattern: string
  action: Action
}

/** Stands for everything a surface covers, and as a surface for everything no rule names */
export const anything = '*'

export function ruleFiles(cwd: string, projectTrusted: boolean): RuleFile[] {
  const files = (directory: string, scope: Scope): RuleFile[] =>
    ['config.json', 'config.local.json'].map(name => ({
      path: join(directory, 'extensions', 'pi-permission-system', name),
      scope,
    }))

  return [...files(getAgentDir(), 'global'), ...(projectTrusted ? files(join(cwd, '.pi'), 'project') : [])]
}

type Surface = string | Record<string, unknown>

const read = (path: string): string => (existsSync(path) ? readFileSync(path, 'utf8') : '')

interface Config {
  permission?: Record<string, Surface>
  shellTools?: Record<string, unknown>
}

function parseConfig(path: string, text: string): Config {
  if (text.trim() === '') {
    return {}
  }
  const errors: { error: number; offset: number; length: number }[] = []
  const root = parse(text, errors, { allowTrailingComma: true }) as Config | undefined
  const [first] = errors
  if (first !== undefined) {
    throw new Error(`${path} is not valid JSON (${printParseErrorCode(first.error)} at character ${first.offset})`)
  }

  return root ?? {}
}

const permissionOf = (path: string, text: string): Record<string, Surface> => parseConfig(path, text).permission ?? {}

/** Tools that run commands under another name, so the rules for commands hold for them instead of their own */
export function shellTools(files: readonly RuleFile[]): string[] {
  return files.flatMap(({ path }) => Object.keys(parseConfig(path, read(path)).shellTools ?? {}))
}

function actionOf(value: unknown): Action | undefined {
  const action = value !== null && typeof value === 'object' ? (value as { action?: unknown }).action : value

  return action === 'allow' || action === 'ask' || action === 'deny' ? action : undefined
}

/** Every rule in the order they are checked, where the last one that matches decides */
export function readRules(files: readonly RuleFile[]): Rule[] {
  return files.flatMap(file =>
    Object.entries(permissionOf(file.path, read(file.path))).flatMap(([surface, value]) =>
      Object.entries(typeof value === 'string' ? { [anything]: value } : value).flatMap(([pattern, entry]) => {
        const action = actionOf(entry)

        return action === undefined ? [] : [{ file, surface, pattern, action }]
      }),
    ),
  )
}

/** What a surface does where no exception applies, and the rule that says so, if it is not the one for everything else */
export function normally(rules: readonly Rule[], surface: string): { action: Action; rule: Rule | undefined } {
  const rule = rules.findLast(one => one.surface === surface && one.pattern === anything)
  const fallback = rules.findLast(one => one.surface === anything && one.pattern === anything)

  return { action: rule?.action ?? fallback?.action ?? 'ask', rule }
}

/** Whether everything that matches `narrow` also matches `wide`, by the permission system's wildcards */
function covers(wide: string, narrow: string): boolean {
  const [outer, inner] = [wide, narrow].map(pattern => pattern.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, homedir()))
  const source = outer!
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '.*')
    .replaceAll('?', '[^*]')
    // "git *" also matches a bare "git"
    .replace(/ \.\*$/, '( .*)?')

  return new RegExp(`^${source}$`, 's').test(inner!)
}

/** The later rule that leaves `rule` without any effect */
export function overriddenBy(rules: readonly Rule[], rule: Rule): Rule | undefined {
  return rules.slice(rules.indexOf(rule) + 1).find(
    later =>
      // The rule for everything only speaks where no other one does
      (later.surface === rule.surface || (later.surface !== anything && covers(later.surface, rule.surface))) &&
      covers(later.pattern, rule.pattern),
  )
}

function edit(file: RuleFile, change: (permission: Record<string, Surface>, set: Setter) => void): void {
  let text = read(file.path)
  const set: Setter = (path, value, before) => {
    text = applyEdits(
      text,
      modify(text, ['permission', ...path], value, {
        formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' },
        ...(before === undefined ? {} : { getInsertionIndex: before }),
      }),
    )
  }
  change(permissionOf(file.path, text), set)
  mkdirSync(dirname(file.path), { recursive: true })
  writeFileSync(file.path, text.endsWith('\n') ? text : `${text}\n`)
}

/** Sets one value in the file's text, so its comments and other settings stay; `before` places a new key */
type Setter = (path: string[], value: unknown, before?: (keys: string[]) => number) => void

/** The last match decides, so a new rule goes before the narrower ones it would otherwise undo */
const beforeNarrower =
  (added: string) =>
  (keys: string[]): number => {
    const narrower = keys.findIndex(key => (added === anything || key !== anything) && covers(added, key))

    return narrower === -1 ? keys.length : narrower
  }

export function setRule(file: RuleFile, surface: string, pattern: string, action: Action): void {
  edit(file, (permission, set) => {
    const current = permission[surface]
    if (typeof current === 'object' && actionOf(current[pattern]) === action) {
      // Written anew, a block would lose the reason it gives the agent
      return
    }
    if (current === undefined || (pattern === anything && typeof current === 'string')) {
      set([surface], pattern === anything ? action : { [pattern]: action }, beforeNarrower(surface))

      return
    }
    if (typeof current === 'string') {
      set([surface], { [anything]: current })
    }
    set([surface, pattern], action, beforeNarrower(pattern))
  })
}

export function removeRule({ file, surface, pattern }: Rule): void {
  edit(file, (permission, set) => {
    const current = permission[surface]
    const last = typeof current !== 'object' || Object.keys(current).length === 1
    set(last ? [surface] : [surface, pattern], undefined)
  })
}

/** The file a new rule goes to, chosen so that the rules already there do not undo it */
export function fileForNewRule(files: readonly RuleFile[], rules: readonly Rule[], scope: Scope, surface: string, pattern: string): RuleFile {
  const own = files.filter(file => file.scope === scope)
  if (scope === 'project') {
    // The other one is meant to be shared with the repository
    return own.at(-1)!
  }
  const holds = (file: RuleFile): boolean => rules.some(rule => rule.file === file && rule.surface === surface)

  // What holds for everything has to come before the exceptions
  return (pattern === anything ? own.find(holds) : own.findLast(holds)) ?? own[0]!
}

import type { ThemeColor } from '@earendil-works/pi-coding-agent'
import type { AuthorizerVerdict, PromptPermissionDetails } from '@gotgenes/pi-permission-system'
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { getAgentDir } from '@earendil-works/pi-coding-agent'

/** What happens to an ask; the permission system's allow and deny rules hold in every mode */
export type Mode = 'read-only' | 'ask' | 'edits' | 'auto' | 'full'

/** Full access is only ever turned on by hand, for one session */
export type StartMode = Exclude<Mode, 'full'>

/** The colour tells in the status line how much runs without the user */
export const modes: Readonly<Record<Mode, { label: string; color: ThemeColor; description: string }>> = {
  'read-only': { label: 'Read only', color: 'accent', description: 'File edits are refused, anything else asks you.' },
  ask: { label: 'Ask me', color: 'muted', description: 'Everything asks you, no model looks at it.' },
  edits: { label: 'Accept edits', color: 'warning', description: 'File edits in this project run, anything else asks you.' },
  auto: { label: 'Auto-review', color: 'success', description: 'A model checks everything, and only what it blocks asks you.' },
  full: { label: 'Full access', color: 'error', description: 'Everything your rules do not deny runs, unchecked.' },
}

export const modeNames = Object.keys(modes) as Mode[]
export const startModes = modeNames.filter((mode): mode is StartMode => mode !== 'full')

function gateOf({ accessIntent, surface }: PromptPermissionDetails): string {
  return accessIntent?.surface ?? surface ?? ''
}

function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** The path from `directory` to `path`, or undefined when it lies outside */
function pathInside(directory: string, path: string): string | undefined {
  const inner = relative(realPath(directory), path)

  return inner === '..' || inner.startsWith(`..${sep}`) || isAbsolute(inner) ? undefined : inner
}

/** An edit of the project's own files, leaving out those that run code or loosen permissions later */
function isProjectEdit(details: PromptPermissionDetails, cwd: string): boolean {
  // Symlinks are already resolved in it
  const path = details.accessIntent?.boundaryValue
  if (!/^(?:write|edit)$/.test(gateOf(details)) || !path) {
    return false
  }
  const inner = pathInside(cwd, path)

  return (
    inner !== undefined &&
    !inner.split(sep).some(part => part === '.git' || part === '.pi') &&
    pathInside(getAgentDir(), path) === undefined
  )
}

/** The verdict the mode gives by itself, or undefined when the reviewer decides */
export function decideByMode(mode: Mode, details: PromptPermissionDetails, cwd: string): AuthorizerVerdict | undefined {
  switch (mode) {
    case 'read-only':
      return /^(?:write|edit)$|_write$/.test(gateOf(details))
        ? {
            kind: 'deny',
            reason:
              'The user set this session to read only, so files stay as they are. Do not change them another way; describe the change instead',
          }
        : { kind: 'defer' }
    case 'ask':
      return { kind: 'defer' }
    case 'edits':
      return { kind: isProjectEdit(details, cwd) ? 'allow' : 'defer' }
    case 'full':
      return { kind: 'allow' }
    case 'auto':
      return undefined
  }
}

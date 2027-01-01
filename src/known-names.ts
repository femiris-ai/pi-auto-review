import type { ExtensionAPI, ToolInfo } from '@earendil-works/pi-coding-agent'
import { anything } from './rules.ts'
import { plain } from './text.ts'

/** Something a rule can be about, so that nobody has to type its name */
export interface KnownName {
  pattern: string
  /** What the user knows it by, in full and within its group */
  name: string
  label: string
  description: string
  /** The extension it comes from */
  origin?: string
  /** What can be picked one by one instead */
  members?: KnownName[]
}

const mcpPrefix = 'mcp__'
const skillPrefix = 'skill:'

/** Servers and skills describe themselves, often at length */
const firstLine = (text: string | undefined): string => {
  const line = plain(text ?? '').trim().split('\n')[0]!

  return line.length > 200 ? `${line.slice(0, 199)}…` : line
}

/** The MCP servers Pi has connected or is connecting to, each with its tools */
function mcpServers(pi: ExtensionAPI): KnownName[] {
  const servers = new Map<string, KnownName & { members: KnownName[] }>()
  const serverOf = ({ name, aliases, description }: NonNullable<ToolInfo['namespace']>) => {
    const label = aliases?.[0] ?? name.slice(mcpPrefix.length)
    const server = servers.get(name) ?? {
      pattern: `${name}__*`,
      name: `${label}: all tools`,
      label,
      description: firstLine(description),
      members: [],
    }
    servers.set(name, server)

    return server
  }
  for (const { namespace } of pi.getPendingNamespaces()) {
    if (namespace.name.startsWith(mcpPrefix)) {
      serverOf(namespace)
    }
  }
  for (const { name, namespace, description, exposure } of pi.getAllTools()) {
    // Tools of a server that is gone stay registered, but hidden
    if (exposure !== 'hidden' && name.startsWith(mcpPrefix) && namespace !== undefined && name.startsWith(`${namespace.name}__`)) {
      const server = serverOf(namespace)
      const label = name.slice(namespace.name.length + 2)
      server.members.push({ pattern: name, name: `${server.label}: ${label}`, label, description: firstLine(description) })
    }
  }

  return [...servers.values()].sort((a, b) => a.label.localeCompare(b.label))
}

function skills(pi: ExtensionAPI): KnownName[] {
  return pi
    .getCommands()
    .filter(({ name, source }) => source === 'skill' && name.startsWith(skillPrefix))
    .map(({ name, description }) => {
      const skill = name.slice(skillPrefix.length)

      return { pattern: skill, name: skill, label: skill, description: firstLine(description) }
    })
}

/** Tools no other kind of rule covers, by Pi or its extensions */
function otherTools(pi: ExtensionAPI): KnownName[] {
  return pi
    .getAllTools()
    .filter(({ name, exposure }) => exposure !== 'hidden' && !name.startsWith(mcpPrefix))
    .map(({ name, description, sourceInfo }) => ({
      pattern: name,
      name,
      label: name,
      description: firstLine(description),
      // npm:pi-subagents, git:github.com/someone/pi-trans
      origin: sourceInfo.source.replace(/^npm:|^git:.*\//, ''),
    }))
    .sort((a, b) => a.label.localeCompare(b.label))
}

/** By the surface their rules are written under, with the other tools under that for everything else */
export function knownNames(pi: ExtensionAPI): Record<string, KnownName[]> {
  return { mcp: mcpServers(pi), skill: skills(pi), [anything]: otherTools(pi) }
}

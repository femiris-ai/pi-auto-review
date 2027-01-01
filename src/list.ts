import type { Theme } from '@earendil-works/pi-coding-agent'
import type { SettingsListTheme } from '@earendil-works/pi-tui'

export const current = '✓'

export function listTheme(theme: Theme): SettingsListTheme {
  return {
    label: (text, selected) => (selected ? theme.fg('accent', text) : text),
    value: (text, selected) => theme.fg(selected ? 'accent' : 'muted', text),
    description: text => theme.fg('muted', text),
    cursor: theme.fg('accent', '→ '),
    hint: text => theme.fg('dim', text),
  }
}

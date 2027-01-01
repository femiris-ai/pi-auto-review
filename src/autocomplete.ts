import type { AutocompleteProvider } from '@earendil-works/pi-tui'

const hiddenCommands = 'permission-system:'
const revealedBy = '/permission-'

/** Leaves pi-permission-system's commands out of the slash menu, where they crowd out /permission, until typed for */
export function hidePermissionSystemCommands(current: AutocompleteProvider): AutocompleteProvider {
  return {
    async getSuggestions(lines, cursorLine, cursorCol, options) {
      const suggestions = await current.getSuggestions(lines, cursorLine, cursorCol, options)
      if (suggestions === null || !suggestions.prefix.startsWith('/') || suggestions.prefix.startsWith(revealedBy)) {
        return suggestions
      }
      const items = suggestions.items.filter(({ value }) => !value.startsWith(hiddenCommands))

      return items.length === 0 ? null : { ...suggestions, items }
    },
    applyCompletion: (...args) => current.applyCompletion(...args),
    shouldTriggerFileCompletion: (...args) => current.shouldTriggerFileCompletion?.(...args) ?? true,
  }
}

import { applyThemeSettings, rememberBootTheme, setUserThemes, watchSystemTheme } from './utils/theme'
import { applyLanguageSetting } from './i18n'
import { applyUiFont } from './utils/ui-font'
import { unsavedSettingsDraft } from './utils/settings-autosave'
import { clampSidebarWidth } from '../../shared/sidebar-width'
import { isBrowserPaneUrl } from '../../shared/browser-pane'
import type { AppActions, StoreGet } from './store'
import type { SessionSet } from './store-session-actions'

/** Settings actions of the app store. Saving and the draft live here; the rest of the store reads them. */
export function createSettingsActions(set: SessionSet, get: StoreGet): Pick<AppActions,
  'loadSettings' | 'setSettingsDraft' | 'setPermissionRulesDraft' | 'clearSettingsDraft' | 'settleSettingsDraft'
  | 'settlePermissionRulesDraft' | 'setPermissionMode' | 'updateSkillGroups' | 'updateSshHosts' | 'saveSidebarWidth'
  | 'toggleSessionGroupCollapsed' | 'saveBrowserPaneUrl'
> {
  return {
  loadSettings: async () => {
    try {
      const settings = await window.piDesktop.settings.getAll()
      set({ settings })

      // User themes are optional: when the list fails, the built-in themes,
      // font size, and language below must still apply.
      try {
        const { themes, warnings } = await window.piDesktop.themes.list()
        for (const warning of warnings) {
          console.warn(warning)
        }
        setUserThemes(themes)
      } catch (error) {
        console.warn('[settings] user themes unavailable', error)
      }

      applyThemeSettings(settings)
      rememberBootTheme(settings)
      // Re-apply on OS light/dark changes while the app is open, but only
      // when the effective (draft or saved) theme is 'system'.
      watchSystemTheme(() => {
        const state = get()
        return state.settingsDraft.theme ?? state.settings?.theme ?? 'system'
      })

      // Apply font size
      document.documentElement.style.fontSize = `${settings.fontSize}px`
      applyUiFont(settings.uiFontFamily)

      // Settings reload after each save, so this also applies a changed language.
      await applyLanguageSetting(settings.language)
    } catch {
      // Silent failure
    }
  },

  setSettingsDraft: (patch) =>
    set((state) => ({ settingsDraft: { ...state.settingsDraft, ...patch } })),

  setPermissionRulesDraft: (scope, rules) =>
    set((state) => ({ permissionRulesDrafts: { ...state.permissionRulesDrafts, [scope]: rules } })),

  clearSettingsDraft: () =>
    set({ settingsDraft: {}, permissionRulesDrafts: { global: null, workspace: null } }),

  settleSettingsDraft: (written) =>
    set((state) => ({ settingsDraft: unsavedSettingsDraft(state.settingsDraft, written) })),

  settlePermissionRulesDraft: (scope, written) =>
    set((state) => state.permissionRulesDrafts[scope] === written
      ? { permissionRulesDrafts: { ...state.permissionRulesDrafts, [scope]: null } }
      : {}),

  setPermissionMode: async (mode) => {
    if (!(await get().confirmSessionChange('permissionMode'))) return
    const updated = await window.piDesktop.settings.save({ permissionMode: mode })
    set({ settings: updated })
    if (get().piStatus === 'running') {
      await get().restartPi()
    }
    await get().applyPermissionModeToSessions()
  },

  updateSkillGroups: async (change) => {
    const current = get().settings
    if (!current) return
    // Shown at once and saved after, so quick edits (collapse, then move)
    // each build on the last one instead of on a save still in flight.
    const skillGroups = change(current.skillGroups)
    set({ settings: { ...current, skillGroups } })
    try {
      const updated = await window.piDesktop.settings.save({ skillGroups })
      if (get().settings?.skillGroups === skillGroups) set({ settings: updated })
    } catch {
      await get().loadSettings()
    }
  },

  updateSshHosts: async (change) => {
    const current = get().settings
    if (!current) return
    const sshHosts = change(current.sshHosts)
    set({ settings: { ...current, sshHosts } })
    try {
      const updated = await window.piDesktop.settings.save({ sshHosts })
      if (get().settings?.sshHosts === sshHosts) set({ settings: updated })
    } catch {
      await get().loadSettings()
    }
  },

  saveSidebarWidth: async (width) => {
    // Called once when a drag ends, never per mousemove — the live width is local
    // to the sidebar so dragging does not write settings.json on every pixel.
    const updated = await window.piDesktop.settings.save({
      sidebarWidth: clampSidebarWidth(width),
    })
    set({ settings: updated })
  },

  toggleSessionGroupCollapsed: async (projectPath) => {
    const current = get().settings?.collapsedSessionGroups ?? []
    const next = current.includes(projectPath)
      ? current.filter((p) => p !== projectPath)
      : [...current, projectPath]
    const updated = await window.piDesktop.settings.save({ collapsedSessionGroups: next })
    set({ settings: updated })
  },

  saveBrowserPaneUrl: async (workspacePath, url) => {
    const current = get().settings?.browserPaneUrls ?? {}
    if (!isBrowserPaneUrl(url) || current[workspacePath] === url) return
    const updated = await window.piDesktop.settings.save({ browserPaneUrls: { ...current, [workspacePath]: url } })
    set({ settings: updated })
  },
  }
}

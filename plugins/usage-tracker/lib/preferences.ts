export const SIDEBAR_PROVIDER_IDS = [
  "claudeCode",
  "codex",
  "antigravity",
] as const;

export type SidebarProviderId = (typeof SIDEBAR_PROVIDER_IDS)[number];

export interface UsageTrackerPreferences {
  enableClaudeCode: boolean;
  enableCodex: boolean;
  enableAntigravity: boolean;
}

export function enabledSidebarProviderIds(
  preferences: UsageTrackerPreferences,
): SidebarProviderId[] {
  return SIDEBAR_PROVIDER_IDS.filter((providerId) => {
    switch (providerId) {
      case "claudeCode":
        return preferences.enableClaudeCode;
      case "codex":
        return preferences.enableCodex;
      case "antigravity":
        return preferences.enableAntigravity;
    }
  });
}

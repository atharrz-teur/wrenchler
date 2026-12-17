export interface WrenchlerUiPrefs {
  fontSize: 'small' | 'medium' | 'large';
  lineStyle: 'raw' | 'readable';
  foldRepeated: boolean;
  compactMode: boolean;
  showTimestamps: boolean;
  softWrap: boolean;
  highlightErrorRows: boolean;
  showStreamLabels: boolean;
  followRecreated: boolean;
  showStoppedContainers: boolean;
}

export const DEFAULT_UI_PREFS: WrenchlerUiPrefs = {
  fontSize: 'medium',
  lineStyle: 'readable',
  foldRepeated: true,
  compactMode: false,
  showTimestamps: true,
  softWrap: true,
  highlightErrorRows: true,
  showStreamLabels: false,
  followRecreated: true,
  showStoppedContainers: true,
};

const KEY = 'wrenchler-ui-prefs-v1';

export function loadUiPrefs(): WrenchlerUiPrefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULT_UI_PREFS };
    return { ...DEFAULT_UI_PREFS, ...(JSON.parse(raw) as Partial<WrenchlerUiPrefs>) };
  } catch {
    return { ...DEFAULT_UI_PREFS };
  }
}

export function saveUiPrefs(prefs: WrenchlerUiPrefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

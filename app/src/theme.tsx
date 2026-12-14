import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  createContext,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { Appearance, Platform, useColorScheme } from 'react-native';

export type ThemePreference = 'system' | 'light' | 'dark';
export type ColorScheme = 'light' | 'dark';

const light = {
  background: '#f4f5f7',
  card: '#ffffff',
  text: '#111827',
  mutedText: '#475467',
  border: '#d0d5dd',
  accent: '#111827',
  onAccent: '#ffffff',
  placeholder: '#98a2b3',
  error: '#b42318',
  success: '#067647',
  shadowOpacity: 0.06,
};

export type Colors = typeof light;

const dark: Colors = {
  background: '#0c111d',
  card: '#161b26',
  text: '#f5f5f6',
  mutedText: '#94969c',
  border: '#333741',
  accent: '#f5f5f6',
  onAccent: '#0c111d',
  placeholder: '#61646c',
  error: '#f97066',
  success: '#47cd89',
  shadowOpacity: 0,
};

export const palettes: Record<ColorScheme, Colors> = { light, dark };

const STORAGE_KEY = 'token-ninja.theme';

type ThemeContextValue = {
  colors: Colors;
  scheme: ColorScheme;
  preference: ThemePreference;
  setPreference: (preference: ThemePreference) => void;
};

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

function isPreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

/**
 * Light and dark themes. Follows the device setting until the user picks one, and remembers
 * their choice across launches.
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreferenceState] = useState<ThemePreference>('system');

  useEffect(() => {
    AsyncStorage.getItem(STORAGE_KEY)
      .then((saved) => {
        if (isPreference(saved)) setPreferenceState(saved);
      })
      .catch(() => {}); // storage unavailable: keep following the system
  }, []);

  useEffect(() => {
    // On iOS this also themes native parts we don't draw ourselves, like the keyboard.
    if (Platform.OS !== 'web')
      Appearance.setColorScheme(preference === 'system' ? 'auto' : preference);
  }, [preference]);

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next);
    AsyncStorage.setItem(STORAGE_KEY, next).catch(() => {});
  }, []);

  const system = useColorScheme();
  const scheme: ColorScheme =
    preference === 'system' ? (system === 'dark' ? 'dark' : 'light') : preference;

  const value = useMemo(
    () => ({ colors: palettes[scheme], scheme, preference, setPreference }),
    [scheme, preference, setPreference],
  );
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const theme = useContext(ThemeContext);
  if (!theme) throw new Error('useTheme must be used inside <ThemeProvider>');
  return theme;
}

/** Builds a component's styles from the current colors, rebuilding only when the theme changes. */
export function useThemedStyles<T>(make: (colors: Colors) => T): T {
  const { colors } = useTheme();
  return useMemo(() => make(colors), [colors, make]);
}

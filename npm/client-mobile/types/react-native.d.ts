// The small part of the React Native API this package uses. Declared locally so the
// package builds and tests without installing react-native; the real module is
// resolved by Metro at app build time. No public type of this package refers to it.
declare module 'react-native' {
  export type AppStateStatus = 'active' | 'background' | 'inactive' | 'unknown' | 'extension';
  export const AppState: {
    readonly currentState: AppStateStatus | null;
    addEventListener(type: 'change', listener: (state: AppStateStatus) => void): { remove(): void };
  };
  export const Platform: { readonly OS: 'ios' | 'android' | 'web' | 'windows' | 'macos' };
}

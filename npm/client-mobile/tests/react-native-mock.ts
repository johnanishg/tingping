/** Test double for the parts of `react-native` the package uses. */
type AppStateStatus = 'active' | 'background' | 'inactive' | 'unknown' | 'extension';
type Listener = (state: AppStateStatus) => void;

const listeners = new Set<Listener>();
let state: AppStateStatus = 'active';

export const AppState = {
  get currentState(): AppStateStatus {
    return state;
  },
  addEventListener(_type: 'change', listener: Listener): { remove(): void } {
    listeners.add(listener);
    return { remove: () => void listeners.delete(listener) };
  },
};

export const Platform = { OS: 'ios' as 'ios' | 'android' | 'web' | 'windows' | 'macos' };

export const mock = {
  setAppState(next: AppStateStatus): void {
    state = next;
    for (const listener of [...listeners]) listener(next);
  },
  listenerCount(): number {
    return listeners.size;
  },
  reset(): void {
    listeners.clear();
    state = 'active';
    Platform.OS = 'ios';
  },
};

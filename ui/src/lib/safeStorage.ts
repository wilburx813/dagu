// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Ensures `window.localStorage` and `window.sessionStorage` never throw a
 * `SecurityError` when the UI runs inside a cross-scheme embedded iframe
 * (such as VS Code's built-in Simple Browser under `vscode-file://` ->
 * `vscode-webview://`). Falls back to an in-memory `Storage` implementation
 * only when browser storage access is blocked.
 */
function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(String(key), String(value));
    },
  };
}

function guardStorage(prop: 'localStorage' | 'sessionStorage'): void {
  if (typeof window === 'undefined') return;
  try {
    const s = window[prop];
    const probeKey = '__dagu_storage_probe__';
    s.setItem(probeKey, '1');
    s.removeItem(probeKey);
  } catch {
    try {
      Object.defineProperty(window, prop, {
        configurable: true,
        enumerable: true,
        value: createMemoryStorage(),
      });
    } catch {
      // Ignore if window property cannot be redefined.
    }
  }
}

guardStorage('localStorage');
guardStorage('sessionStorage');

if (typeof document !== 'undefined') {
  try {
    void document.cookie;
  } catch {
    let memCookie = '';
    try {
      Object.defineProperty(document, 'cookie', {
        configurable: true,
        enumerable: true,
        get: () => memCookie,
        set: (v: string) => {
          memCookie = String(v);
        },
      });
    } catch {
      // Ignore if document.cookie cannot be redefined.
    }
  }
}

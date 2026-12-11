/** @param {HTMLElement} root @param {string | undefined} prefix @param {string} key */
export function editorStorage(root, prefix, key) {
  const name = prefix ? `${prefix}.${key}` : key;
  return {
    read() {
      if (prefix === undefined) return {};
      try {
        return JSON.parse(root.ownerDocument.defaultView.localStorage.getItem(name) ?? '{}') ?? {};
      } catch {
        return {};
      }
    },
    write(value) {
      if (prefix === undefined) return;
      try {
        root.ownerDocument.defaultView.localStorage.setItem(name, JSON.stringify(value));
      } catch {
        // The current editor can still use its in-memory settings.
      }
    },
  };
}

export interface ObjectUrlHost {
  createObjectURL: (blob: Blob) => string;
  revokeObjectURL: (url: string) => void;
}

export interface ObjectUrlScope {
  readonly size: number;
  create: (blob: Blob) => string;
  owns: (url: string) => boolean;
  revoke: (url: string | null | undefined) => boolean;
  clear: () => void;
  dispose: () => void;
}

export function createObjectUrlScope(host: ObjectUrlHost = URL): ObjectUrlScope {
  const urls = new Set<string>();
  let disposed = false;
  function revoke(url: string | null | undefined): boolean {
    if (!url || !urls.delete(url)) return false;
    host.revokeObjectURL(url);
    return true;
  }
  function clear(): void {
    for (const url of [...urls]) revoke(url);
  }
  return {
    get size() { return urls.size; },
    create(blob) {
      if (disposed) throw new Error('Cannot create an object URL after its owner is disposed');
      const url = host.createObjectURL(blob);
      urls.add(url);
      return url;
    },
    owns(url) { return urls.has(url); },
    revoke,
    clear,
    dispose() {
      if (disposed) return;
      disposed = true;
      clear();
    },
  };
}

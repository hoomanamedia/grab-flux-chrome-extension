// Fichiers temporaires dans l'Origin Private File System : les segments sont écrits sur disque
// au fil de l'eau, la mémoire reste faible même pour de longues vidéos.

const DIR = 'grabflux-tmp';

async function tmpDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DIR, { create: true });
}

export async function createTemp(name) {
  try {
    const dir = await tmpDir();
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    let size = 0;
    return {
      name,
      get size() { return size; },
      async write(chunk) { await writable.write(chunk); size += chunk.byteLength; },
      async close() { await writable.close(); },
      async abort() { try { await writable.abort(); } catch { /* déjà fermé */ } },
      file: () => handle.getFile(),
      async remove() { try { await dir.removeEntry(name); } catch { /* absent */ } },
    };
  } catch {
    return createMemoryTemp(name);
  }
}

// Repli si l'OPFS est indisponible : Chrome déporte de lui-même les gros Blob sur disque.
function createMemoryTemp(name) {
  let pending = [];
  let pendingBytes = 0;
  const blobs = [];
  let size = 0;
  const seal = () => {
    if (pending.length) { blobs.push(new Blob(pending)); pending = []; pendingBytes = 0; }
  };
  return {
    name,
    get size() { return size; },
    async write(chunk) {
      pending.push(chunk);
      pendingBytes += chunk.byteLength;
      size += chunk.byteLength;
      if (pendingBytes > 32 * 1024 * 1024) seal();
    },
    async close() { seal(); },
    async abort() { pending = []; blobs.length = 0; },
    async file() { seal(); return new File(blobs, name); },
    async remove() { blobs.length = 0; },
  };
}

export async function clearAllTemps() {
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(DIR, { recursive: true });
  } catch { /* rien à nettoyer */ }
}

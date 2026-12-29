const ROOT_DIRECTORY = "choreo-viewer";
const VIDEO_DIRECTORY = "videos";

export type OfflineStorageErrorCode = "unsupported" | "quota" | "write";
export type SaveProgress = (fraction: number) => void;

export class OfflineStorageError extends Error {
  readonly code: OfflineStorageErrorCode;

  constructor(message: string, code: OfflineStorageErrorCode) {
    super(message);
    this.name = "OfflineStorageError";
    this.code = code;
  }
}

export interface StorageEstimateSummary {
  usage: number;
  quota: number;
}

const SYNC_WRITER = `
const CHUNK = 4 * 1024 * 1024;
self.onmessage = async (event) => {
  const { fileName, file } = event.data;
  try {
    const root = await navigator.storage.getDirectory();
    const app = await root.getDirectoryHandle(${JSON.stringify(ROOT_DIRECTORY)}, { create: true });
    const directory = await app.getDirectoryHandle(${JSON.stringify(VIDEO_DIRECTORY)}, { create: true });
    const handle = await directory.getFileHandle(fileName, { create: true });
    if (typeof handle.createSyncAccessHandle !== "function") {
      const error = new Error("Sync access handles are unavailable.");
      error.name = "NotSupportedError";
      throw error;
    }
    const access = await handle.createSyncAccessHandle();
    try {
      let reported = -1;
      for (let offset = 0; offset < file.size; offset += CHUNK) {
        const buffer = await file.slice(offset, offset + CHUNK).arrayBuffer();
        access.write(new Uint8Array(buffer), { at: offset });
        const fraction = file.size ? Math.min(1, (offset + buffer.byteLength) / file.size) : 1;
        const percent = Math.floor(fraction * 100);
        if (percent - reported >= 5) {
          reported = percent;
          self.postMessage({ type: "progress", fraction });
        }
      }
      access.flush();
      access.close();
    } catch (error) {
      try { access.close(); } catch {}
      throw error;
    }
    self.postMessage({ type: "done" });
  } catch (error) {
    self.postMessage({
      type: "error",
      name: (error && error.name) || "Error",
      message: (error && error.message) || "Offline save failed.",
    });
  }
};
`;

export function isOfflineStorageSupported(): boolean {
  return typeof navigator !== "undefined"
    && typeof navigator.storage !== "undefined"
    && typeof navigator.storage.getDirectory === "function";
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) return `${Math.round(value)} B`;
  const text = value >= 10 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, "");
  return `${text} ${units[unit]}`;
}

export function offlineFileName(id: string, name: string): string {
  const safeId = id.replace(/[^a-zA-Z0-9._-]/g, "_");
  const dot = name.lastIndexOf(".");
  const extension = dot >= 0 ? name.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, "") : "";
  return extension && extension.length <= 5 ? `${safeId}.${extension}` : safeId;
}

export async function listOfflineVideoNames(): Promise<Set<string>> {
  const names = new Set<string>();
  if (!isOfflineStorageSupported()) return names;
  try {
    const directory = await videoDirectory(false);
    const iterable = directory as FileSystemDirectoryHandle & {
      keys(): AsyncIterableIterator<string>;
    };
    for await (const name of iterable.keys()) names.add(name);
  } catch {
    // A missing or unreadable directory means nothing is stored offline yet.
  }
  return names;
}

export async function hasOfflineVideo(id: string, name: string): Promise<boolean> {
  if (!isOfflineStorageSupported()) return false;
  try {
    const directory = await videoDirectory(false);
    await directory.getFileHandle(offlineFileName(id, name));
    return true;
  } catch {
    return false;
  }
}

export async function saveOfflineVideo(
  id: string,
  name: string,
  file: File,
  onProgress?: SaveProgress,
): Promise<void> {
  if (!isOfflineStorageSupported()) {
    throw new OfflineStorageError("This browser cannot keep videos offline.", "unsupported");
  }
  await ensureOfflineCapacity(file.size);
  try {
    const directory = await videoDirectory(true);
    const fileName = offlineFileName(id, name);
    if (typeof FileSystemFileHandle !== "undefined" && typeof FileSystemFileHandle.prototype.createWritable === "function") {
      await saveWithWritable(directory, fileName, file, onProgress);
    } else if (typeof Worker !== "undefined") {
      await saveWithSyncAccessHandle(fileName, file, onProgress);
    } else {
      throw new OfflineStorageError("This browser cannot keep videos offline.", "unsupported");
    }
    onProgress?.(1);
  } catch (reason) {
    throw offlineError(reason);
  }
}

export async function readOfflineVideo(id: string, name: string): Promise<File | null> {
  if (!isOfflineStorageSupported()) return null;
  try {
    const directory = await videoDirectory(false);
    const handle = await directory.getFileHandle(offlineFileName(id, name));
    const file = await handle.getFile();
    return withVideoType(file, name);
  } catch {
    return null;
  }
}

export async function removeOfflineVideo(id: string, name: string): Promise<void> {
  if (!isOfflineStorageSupported()) return;
  try {
    const directory = await videoDirectory(false);
    await directory.removeEntry(offlineFileName(id, name));
  } catch {
    // Missing entries are already removed.
  }
}

export async function requestPersistentStorage(): Promise<void> {
  try {
    await navigator.storage?.persist?.();
  } catch {
    // Best-effort only; eviction policy stays with the browser.
  }
}

export async function getStorageEstimate(): Promise<StorageEstimateSummary | null> {
  try {
    const estimate = await navigator.storage?.estimate?.();
    if (!estimate) return null;
    return { usage: estimate.usage ?? 0, quota: estimate.quota ?? 0 };
  } catch {
    return null;
  }
}

async function ensureOfflineCapacity(size: number): Promise<void> {
  const estimate = await getStorageEstimate();
  if (!estimate || estimate.quota <= 0) return;
  if (estimate.usage + size > estimate.quota) {
    throw new OfflineStorageError("Not enough free space to keep this video offline.", "quota");
  }
}

async function saveWithWritable(
  directory: FileSystemDirectoryHandle,
  fileName: string,
  file: File,
  onProgress?: SaveProgress,
): Promise<void> {
  const handle = await directory.getFileHandle(fileName, { create: true });
  const writable = await handle.createWritable();
  try {
    const reader = file.stream().getReader();
    let written = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await writable.write(value);
      written += value.byteLength;
      onProgress?.(file.size ? Math.min(1, written / file.size) : 1);
    }
    await writable.close();
  } catch (reason) {
    await writable.abort().catch(() => undefined);
    throw reason;
  }
}

function saveWithSyncAccessHandle(fileName: string, file: File, onProgress?: SaveProgress): Promise<void> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([SYNC_WRITER], { type: "text/javascript" }));
    const worker = new Worker(url);
    const finish = (error?: unknown) => {
      worker.terminate();
      URL.revokeObjectURL(url);
      if (error === undefined) resolve();
      else reject(error);
    };
    worker.onmessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; fraction?: number; name?: string; message?: string };
      if (data.type === "progress" && typeof data.fraction === "number") {
        onProgress?.(data.fraction);
      } else if (data.type === "done") {
        finish();
      } else if (data.type === "error") {
        const error = new Error(data.message || "Offline save failed.");
        error.name = data.name || "Error";
        finish(error);
      }
    };
    worker.onerror = () => finish(new Error("Offline save worker failed."));
    worker.postMessage({ fileName, file });
  });
}

async function videoDirectory(create: boolean): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  const app = await root.getDirectoryHandle(ROOT_DIRECTORY, { create });
  return app.getDirectoryHandle(VIDEO_DIRECTORY, { create });
}

function offlineError(reason: unknown): OfflineStorageError {
  if (reason instanceof OfflineStorageError) return reason;
  const name = reason instanceof Error || reason instanceof DOMException ? reason.name : "";
  if (name === "QuotaExceededError") {
    return new OfflineStorageError("Not enough free space to keep this video offline.", "quota");
  }
  if (name === "NotSupportedError") {
    return new OfflineStorageError("This browser cannot keep videos offline.", "unsupported");
  }
  return new OfflineStorageError("Could not save this video for offline use.", "write");
}

function withVideoType(file: File, name: string): File {
  if (file.type.startsWith("video/")) return file;
  const type = videoTypeFromName(name);
  return type ? new File([file], name, { type, lastModified: file.lastModified }) : file;
}

function videoTypeFromName(name: string): string {
  const dot = name.lastIndexOf(".");
  const extension = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
  switch (extension) {
    case "mp4":
    case "m4v":
    case "mov":
      return "video/mp4";
    case "webm":
      return "video/webm";
    case "ogv":
    case "ogg":
      return "video/ogg";
    case "mkv":
      return "video/x-matroska";
    default:
      return "";
  }
}

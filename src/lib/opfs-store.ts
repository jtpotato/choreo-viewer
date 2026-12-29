const OFFLINE_DIRECTORY = "offline-videos";

export type OfflineStorageErrorCode = "unsupported" | "quota" | "write";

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

export function isOfflineStorageSupported(): boolean {
  return typeof navigator !== "undefined"
    && typeof navigator.storage !== "undefined"
    && typeof navigator.storage.getDirectory === "function"
    && typeof FileSystemFileHandle !== "undefined"
    && typeof FileSystemFileHandle.prototype.createWritable === "function";
}

export function offlineFileName(id: string, name: string): string {
  const safeId = id.replace(/[^a-zA-Z0-9._-]/g, "_");
  const dot = name.lastIndexOf(".");
  const extension = dot >= 0 ? name.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, "") : "";
  return extension && extension.length <= 5 ? `${safeId}.${extension}` : safeId;
}

export async function hasOfflineVideo(id: string, name: string): Promise<boolean> {
  if (!isOfflineStorageSupported()) return false;
  try {
    const directory = await offlineDirectory(false);
    await directory.getFileHandle(offlineFileName(id, name));
    return true;
  } catch {
    return false;
  }
}

export async function saveOfflineVideo(id: string, name: string, file: File): Promise<void> {
  if (!isOfflineStorageSupported()) {
    throw new OfflineStorageError("This browser cannot keep videos offline.", "unsupported");
  }
  try {
    const directory = await offlineDirectory(true);
    const handle = await directory.getFileHandle(offlineFileName(id, name), { create: true });
    const writable = await handle.createWritable();
    try {
      const reader = file.stream().getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await writable.write(value);
      }
      await writable.close();
    } catch (reason) {
      await writable.abort().catch(() => undefined);
      throw reason;
    }
  } catch (reason) {
    throw offlineError(reason);
  }
}

export async function readOfflineVideo(id: string, name: string): Promise<File | null> {
  if (!isOfflineStorageSupported()) return null;
  try {
    const directory = await offlineDirectory(false);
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
    const directory = await offlineDirectory(false);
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

async function offlineDirectory(create: boolean): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(OFFLINE_DIRECTORY, { create });
}

function offlineError(reason: unknown): OfflineStorageError {
  if (reason instanceof OfflineStorageError) return reason;
  const name = reason instanceof Error || reason instanceof DOMException ? reason.name : "";
  if (name === "QuotaExceededError") {
    return new OfflineStorageError("Not enough free space to keep this video offline.", "quota");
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

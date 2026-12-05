import { unzipSync } from "fflate";
import type { UploadedFile } from "../types";

export interface SavedImageItem extends UploadedFile {
  id: string;
  addedAt: number;
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  bmp: "image/bmp",
  gif: "image/gif",
  avif: "image/avif",
};

const MEDIA_MIME_BY_EXT: Record<string, string> = {
  ...IMAGE_MIME_BY_EXT,
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
};

const DB_NAME = "h3_studio_media_db";
const DB_VERSION = 1;
const STORE_NAME = "uploaded_images";
const MAX_SAVED_IMAGES = 200;

function fileExtension(name: string): string {
  const clean = name.split("?")[0].split("#")[0];
  const idx = clean.lastIndexOf(".");
  return idx >= 0 ? clean.slice(idx + 1).toLowerCase() : "";
}

function isZipFile(file: File): boolean {
  const ext = fileExtension(file.name);
  const type = (file.type || "").toLowerCase();
  return (
    ext === "zip" ||
    type === "application/zip" ||
    type === "application/x-zip-compressed" ||
    type === "multipart/x-zip"
  );
}

export function readImageDimensions(src: string): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        resolve({ width: img.naturalWidth, height: img.naturalHeight });
      } else {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

export function readFileAsUploadedFile(file: File): Promise<UploadedFile> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = async () => {
      const data = String(reader.result || "");
      const ext = fileExtension(file.name);
      const inferredType = file.type || MEDIA_MIME_BY_EXT[ext] || "";
      const isImg = inferredType.startsWith("image/") || data.startsWith("data:image/");
      const url = isImg ? data : URL.createObjectURL(file);
      const dims = isImg ? await readImageDimensions(data) : null;
      resolve({
        name: file.name,
        type: inferredType,
        data,
        url,
        size: file.size,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
      });
    };
    reader.onerror = () => reject(new Error(`Não foi possível ler "${file.name}".`));
    reader.readAsDataURL(file);
  });
}

export async function extractUploadsFromFiles(
  input: FileList | File[],
  options: { allowMedia?: boolean } = {}
): Promise<{ files: UploadedFile[]; fromZipCount: number; skippedCount: number }> {
  const allowMedia = Boolean(options.allowMedia);
  const mimeMap = allowMedia ? MEDIA_MIME_BY_EXT : IMAGE_MIME_BY_EXT;
  const rawFiles = Array.from(input);
  const resolvedFiles: File[] = [];
  let fromZipCount = 0;
  let skippedCount = 0;

  for (const file of rawFiles) {
    if (isZipFile(file)) {
      let archive: Record<string, Uint8Array>;
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        archive = unzipSync(bytes);
      } catch {
        throw new Error(`O arquivo ZIP "${file.name}" está corrompido ou em formato inválido.`);
      }
      const entryNames = Object.keys(archive).sort((a, b) =>
        a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" })
      );
      for (const entryName of entryNames) {
        if (entryName.endsWith("/") || entryName.startsWith("__MACOSX/")) continue;
        const baseName = entryName.split("/").pop() || entryName;
        if (!baseName || baseName.startsWith("._")) continue;
        const ext = fileExtension(baseName);
        const mime = mimeMap[ext];
        if (!mime) {
          skippedCount += 1;
          continue;
        }
        const entryBytes = archive[entryName];
        if (!entryBytes || entryBytes.byteLength === 0) continue;
        const safeBytes = new Uint8Array(entryBytes.byteLength);
        safeBytes.set(entryBytes);
        resolvedFiles.push(new File([safeBytes.buffer], baseName, { type: mime }));
        fromZipCount += 1;
      }
      continue;
    }

    const ext = fileExtension(file.name);
    const mime = file.type || mimeMap[ext] || "";
    const isImage = mime.startsWith("image/");
    const isSupportedMedia = allowMedia && (isImage || mime.startsWith("video/") || mime.startsWith("audio/"));
    if (isImage || isSupportedMedia) {
      resolvedFiles.push(
        file.type ? file : new File([file], file.name, { type: mime })
      );
    } else {
      skippedCount += 1;
    }
  }

  const uploaded: UploadedFile[] = [];
  for (const item of resolvedFiles) {
    uploaded.push(await readFileAsUploadedFile(item));
  }

  return { files: uploaded, fromZipCount, skippedCount };
}

export function imageSignature(file: Pick<UploadedFile, "name" | "size" | "width" | "height" | "data">): string {
  return `${file.name}|${file.size ?? 0}|${file.width ?? 0}x${file.height ?? 0}|${file.data.length}|${file.data.slice(0, 64)}|${file.data.slice(-48)}`;
}

export function mergeIntoImageBank(
  current: SavedImageItem[],
  incoming: UploadedFile[]
): { next: SavedImageItem[]; selectedFirst: SavedImageItem | null; addedCount: number } {
  const imageItems = incoming.filter(
    (item) => item.type.startsWith("image/") || item.data.startsWith("data:image/")
  );
  if (imageItems.length === 0) {
    return { next: current, selectedFirst: null, addedCount: 0 };
  }

  const bySig = new Map<string, SavedImageItem>();
  for (const item of current) {
    bySig.set(imageSignature(item), item);
  }

  const next = [...current];
  let selectedFirst: SavedImageItem | null = null;
  let addedCount = 0;

  for (const file of imageItems) {
    const sig = imageSignature(file);
    const existing = bySig.get(sig);
    if (existing) {
      if (!selectedFirst) selectedFirst = existing;
      continue;
    }
    const created: SavedImageItem = {
      ...file,
      url: file.data || file.url,
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      addedAt: Date.now() + addedCount,
    };
    bySig.set(sig, created);
    next.push(created);
    if (!selectedFirst) selectedFirst = created;
    addedCount += 1;
  }

  const trimmed = next.length > MAX_SAVED_IMAGES ? next.slice(next.length - MAX_SAVED_IMAGES) : next;
  return { next: trimmed, selectedFirst, addedCount };
}

function openMediaDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    if (typeof indexedDB === "undefined") {
      resolve(null);
      return;
    }
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function safeCloseDb(db: IDBDatabase) {
  try {
    db.close();
  } catch {
    // Ignore close failures
  }
}

export async function loadImageBank(): Promise<SavedImageItem[]> {
  const db = await openMediaDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? (req.result as SavedImageItem[]) : [];
        rows.sort((a, b) => (a.addedAt ?? 0) - (b.addedAt ?? 0));
        safeCloseDb(db);
        resolve(
          rows
            .filter((item) => item && typeof item.data === "string" && item.data.length > 0)
            .map((item) => ({
              ...item,
              url: item.data,
            }))
        );
      };
      req.onerror = () => {
        safeCloseDb(db);
        resolve([]);
      };
      tx.onabort = () => {
        safeCloseDb(db);
        resolve([]);
      };
    } catch {
      safeCloseDb(db);
      resolve([]);
    }
  });
}

export async function saveImageBank(items: SavedImageItem[]): Promise<void> {
  const db = await openMediaDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      store.clear();
      for (const item of items.slice(-MAX_SAVED_IMAGES)) {
        store.put({
          id: item.id,
          name: item.name,
          type: item.type,
          data: item.data,
          url: item.data,
          size: item.size,
          width: item.width,
          height: item.height,
          addedAt: item.addedAt,
        });
      }
      tx.oncomplete = () => {
        safeCloseDb(db);
        resolve();
      };
      tx.onerror = () => {
        safeCloseDb(db);
        resolve();
      };
      tx.onabort = () => {
        safeCloseDb(db);
        resolve();
      };
    } catch {
      safeCloseDb(db);
      resolve();
    }
  });
}

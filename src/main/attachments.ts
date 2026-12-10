import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, extname, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import type * as acp from "@agentclientprotocol/sdk";
import type { AttachmentView } from "../shared/types";

// Lampiran prompt. ACP mewajibkan semua agent menerima "resource_link" (tautan ke file),
// sedangkan gambar dan isi file yang disisipkan hanya untuk agent yang mengumumkannya
// di promptCapabilities saat initialize.

export const MAX_ATTACHMENTS = 10;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TEXT_BYTES = 200 * 1024;

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
};

export interface PromptCaps {
  image?: boolean;
  embeddedContext?: boolean;
}

/** File teks: tidak ada byte nol di 8 KB pertama. */
function looksLikeText(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(8192);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return !buf.subarray(0, n).includes(0);
  } finally {
    closeSync(fd);
  }
}

/** Keterangan satu lampiran. Melempar error kalau path tidak bisa dipakai. */
export function describeAttachment(path: string): AttachmentView {
  if (typeof path !== "string" || !isAbsolute(path)) throw new Error("Lampiran harus berupa path lengkap.");
  let st;
  try {
    st = statSync(path);
  } catch {
    throw new Error(`Lampiran tidak ditemukan: ${path}`);
  }
  const name = basename(path) || path;
  if (st.isDirectory()) return { path, name, kind: "folder" };
  if (!st.isFile()) throw new Error(`Bukan file biasa: ${name}`);
  const ext = extname(path).toLowerCase();
  if (IMAGE_TYPES[ext]) return { path, name, kind: "image", size: st.size };
  if (st.size <= MAX_TEXT_BYTES && looksLikeText(path)) return { path, name, kind: "text", size: st.size };
  return { path, name, kind: "file", size: st.size };
}

/**
 * Mengubah lampiran menjadi blok konten ACP sesuai kemampuan agent.
 * Gambar → "image" (kalau agent mendukung), teks kecil → "resource" berisi teks (kalau agent mendukung),
 * selain itu → "resource_link" yang menunjuk ke file atau folder.
 */
export function attachmentBlocks(paths: string[], caps: PromptCaps): { blocks: acp.ContentBlock[]; views: AttachmentView[] } {
  if (paths.length > MAX_ATTACHMENTS) throw new Error(`Maksimal ${MAX_ATTACHMENTS} lampiran per pesan.`);
  const blocks: acp.ContentBlock[] = [];
  const views: AttachmentView[] = [];
  for (const path of paths) {
    const view = describeAttachment(path);
    views.push(view);
    const uri = pathToFileURL(path).href;
    if (view.kind === "image" && caps.image && (view.size ?? 0) <= MAX_IMAGE_BYTES) {
      blocks.push({ type: "image", data: readFileSync(path).toString("base64"), mimeType: IMAGE_TYPES[extname(path).toLowerCase()], uri });
    } else if (view.kind === "text" && caps.embeddedContext) {
      blocks.push({ type: "resource", resource: { uri, mimeType: "text/plain", text: readFileSync(path, "utf8") } });
    } else if (view.kind === "folder") {
      blocks.push({ type: "resource_link", uri, name: view.name, description: "Folder yang dilampirkan pengguna" });
    } else {
      const mimeType = view.kind === "image" ? IMAGE_TYPES[extname(path).toLowerCase()] : undefined;
      blocks.push({ type: "resource_link", uri, name: view.name, size: view.size, ...(mimeType ? { mimeType } : {}) });
    }
  }
  return { blocks, views };
}

/** One message: up to 500 files, 2 GB in all (a document corpus for an Expert, say). */
export const MAX_FILES = 500;
export const MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** One upload request (HQ's ATTACHMENT_COUNT and ATTACHMENT_BYTES): bigger selections go in batches. */
export const BATCH_FILES = 50;
export const BATCH_BYTES = 200 * 1024 * 1024;
const gb = (n: number) => `${Math.round(n / 1024 ** 3)} GB`;
export const SHARE_CACHE = "hq-share-drafts-v1";
export interface Attachment { name: string; size: number; path: string; url: string }

export function validateFiles(files: File[]): string | undefined {
  if (files.length > MAX_FILES) return `Choose up to ${MAX_FILES} files.`;
  if (files.reduce((total, f) => total + f.size, 0) > MAX_BYTES) return `Files must total ${gb(MAX_BYTES)} or less.`;
  const big = files.find((f) => f.size > BATCH_BYTES);
  if (big) return `${big.name} is over ${BATCH_BYTES / 1024 ** 2} MB, the most one file can be.`;
}

export async function uploadFiles(files: File[]): Promise<Attachment[]> {
  if (!files.length) return [];
  const error = validateFiles(files);
  if (error) throw new Error(error);
  // in batches that each fit one request, one after another
  const batches: File[][] = [[]];
  let bytes = 0;
  for (const f of files) {
    const last = batches[batches.length - 1];
    if (last.length && (last.length >= BATCH_FILES || bytes + f.size > BATCH_BYTES)) {
      batches.push([]);
      bytes = 0;
    }
    batches[batches.length - 1].push(f);
    bytes += f.size;
  }
  const out: Attachment[] = [];
  for (const batch of batches) {
    const body = new FormData();
    batch.forEach((f) => body.append("files", f));
    const response = await fetch("/api/attachments", { method: "POST", body });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "Upload failed. Your draft is still here; try again.");
    out.push(...result.attachments);
  }
  return out;
}

/** References are kept in the existing durable message outbox, so a retry never uploads files twice. */
export function attachmentMessage(text: string, files: Attachment[]) {
  if (!files.length) return text;
  return [text, "Attached files (saved on Headquarters; read these files to inspect their contents):",
    ...files.map((f) => `- [${f.name.replace(/[\\[\]\\]/g, "\\$&")}](${f.url})\n  Local file: ${JSON.stringify(f.path)} (${f.size} bytes)`),
  ].filter(Boolean).join("\n");
}

export async function readShare(id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid shared draft.");
  const response = await (await caches.open(SHARE_CACHE)).match("/share-drafts/" + id);
  if (!response) throw new Error("This shared draft is no longer available. Please share it again.");
  const form = await response.formData();
  const parts = [...new Set(["title", "text", "url"].map((key) => form.get(key)).filter((v): v is string => typeof v === "string" && !!v.trim()))];
  // A shared link arrives as the url field, or inside text next to a page title. Keep just the link when there is one.
  const link = (form.get("url") as string | null)?.trim() || parts.join(" ").match(/https?:\/\/\S+/)?.[0];
  const text = link ? link : parts.join("\n");
  const files = form.getAll("files").filter((v): v is File => typeof v !== "string");
  const error = validateFiles(files);
  if (error) throw new Error(error);
  if (!text && !files.length) throw new Error("The sharing app did not provide any text or files. Try attaching the file with +.");
  return { text, files };
}

export async function discardShare(id: string) {
  await (await caches.open(SHARE_CACHE)).delete("/share-drafts/" + id);
}

/**
 * Files on a paste: copied files (Explorer, Finder) and screenshots. A pasted screenshot arrives named "image.png", so it gets a
 * timestamped name instead, and each in one paste a number, so two pastes never collide.
 */
export function pastedFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files = Array.from(data.files);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  return files.map((f, i) => {
    if (!/^image\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name)) return f;
    const ext = f.name.split(".").pop()!.toLowerCase();
    return new File([f], `pasted-${stamp}${files.length > 1 ? `-${i + 1}` : ""}.${ext}`, { type: f.type, lastModified: f.lastModified });
  });
}

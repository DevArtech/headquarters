import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/** One upload request; the page sends bigger selections in batches (apps/web/src/attachments.ts, BATCH_*). */
export const ATTACHMENT_BYTES = 200 * 1024 * 1024;
export const ATTACHMENT_COUNT = 50;
/** An attachment's id: a UUID and a cleaned name, so no separators and no "..". */
export const ATTACHMENT_ID = /^[a-f0-9-]{36}-[a-zA-Z0-9._-]{1,180}$/;

export interface SavedAttachment {
  id: string;
  name: string;
  size: number;
  path: string;
  url: string;
}

/** The name shown for a file: its base name, without control characters, at most 180 characters. */
const cleanName = (raw: string) => path.basename(raw.replaceAll("\\", "/")).replace(/[\r\n\x00-\x1f]/g, "").slice(0, 180) || "attachment";

/** Saves bytes as a new attachment (mode 600, never overwriting), exactly as an upload from the page would be. */
export async function saveAttachment(directory: string, rawName: string, bytes: Uint8Array): Promise<SavedAttachment> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const name = cleanName(rawName);
  const id = randomUUID() + "-" + name.replace(/[^a-zA-Z0-9._-]/g, "_");
  const localPath = path.resolve(directory, id);
  await fs.writeFile(localPath, bytes, { flag: "wx", mode: 0o600 });
  return { id, name, size: bytes.byteLength, path: localPath, url: "/api/attachments/" + id };
}

/**
 * One of the operator's attachments, named the way tools name them: its id, its /api/attachments/ URL or its path in `directory`.
 * Nothing outside that folder can be named. Undefined when there's no such file, or it's bigger than maxBytes.
 */
export async function readAttachment(directory: string, ref: string, maxBytes = ATTACHMENT_BYTES): Promise<{ id: string; name: string; path: string; bytes: Buffer } | undefined> {
  let id = ref.trim().replace(/^(?:https?:\/\/[^/]+)?\/api\/attachments\//, "");
  if (path.isAbsolute(id) && path.dirname(id) === path.resolve(directory)) id = path.basename(id);
  if (!ATTACHMENT_ID.test(id)) return undefined;
  const file = path.join(directory, id);
  const stat = await fs.stat(file).catch(() => null);
  if (!stat?.isFile() || stat.size > maxBytes) return undefined;
  const bytes = await fs.readFile(file).catch(() => undefined);
  return bytes && { id, name: id.slice(37), path: file, bytes };
}

/** Mounted behind HQ authentication. Files remain local and are always served as downloads. */
export function attachmentRoutes(directory: string) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    return next();
  });
  app.post("/", bodyLimit({ maxSize: ATTACHMENT_BYTES + 1024 * 1024,
    onError: (c) => c.json({ error: "One upload must total 200 MB or less." }, 413) }), async (c) => {
    let form: FormData;
    try { form = await c.req.raw.formData(); }
    catch { return c.json({ error: "Could not read the attached files." }, 400); }
    const files = form.getAll("files").filter((v): v is File => typeof v !== "string");
    if (!files.length || files.length > ATTACHMENT_COUNT)
      return c.json({ error: `Send between one and ${ATTACHMENT_COUNT} files at a time.` }, 400);
    if (files.reduce((n, f) => n + f.size, 0) > ATTACHMENT_BYTES)
      return c.json({ error: "One upload must total 200 MB or less." }, 413);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const written: string[] = [];
    try {
      const attachments = [];
      for (const file of files) {
        const saved = await saveAttachment(directory, file.name, new Uint8Array(await file.arrayBuffer()));
        written.push(saved.path);
        attachments.push({ name: saved.name, size: file.size, path: saved.path, url: saved.url });
      }
      return c.json({ attachments });
    } catch {
      await Promise.all(written.map((f) => fs.unlink(f).catch(() => {})));
      return c.json({ error: "Could not save the files. Please try again." }, 500);
    }
  });
  app.get("/:id", async (c) => {
    const id = c.req.param("id");
    if (!ATTACHMENT_ID.test(id)) return c.notFound();
    try {
      const bytes = await fs.readFile(path.join(directory, id));
      c.header("Content-Type", "application/octet-stream");
      c.header("Content-Disposition", 'attachment; filename="' + id.slice(37) + '"');
      c.header("X-Content-Type-Options", "nosniff");
      return c.body(bytes);
    } catch { return c.notFound(); }
  });
  return app;
}

/**
 * The Expert search models' own process (see models.ts): runs embed and rerank for its parent over IPC, so a native crash
 * in onnxruntime-node takes down only this child, never Headquarters.
 */
import { realInProcess } from "./models.js";

type Req = { id: number; op: "embed"; texts: string[]; kind: "query" | "passage" } | { id: number; op: "rerank"; query: string; docs: string[] };

process.on("message", async (m: Req) => {
  try {
    const result = m.op === "embed"
      ? (await realInProcess.embed(m.texts, m.kind)).map((a) => Array.from(a))
      : await realInProcess.rerank(m.query, m.docs);
    process.send?.({ id: m.id, ok: true, result });
  } catch (e) {
    process.send?.({ id: m.id, ok: false, error: (e as Error).message || String(e) });
  }
});
process.on("disconnect", () => process.exit(0));

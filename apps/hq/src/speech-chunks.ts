/**
 * Kokoro silently truncates its input (about 510 phonemes: roughly 21.6 s of speech, 450-500 characters), so anything
 * longer has to be spoken in pieces. Split at the most natural break that fits: sentence, then clause, then word.
 * Text is never dropped, and a chunk never exceeds max unless a single word does (which is then hard-split).
 */
export const SPEECH_CHUNK_CHARS = 250;

const BREAKS = [/(?<=[.!?…])\s+/, /(?<=[:;])\s+|\n+/, /(?<=,)\s+|\s+[-–—]\s+/, /\s+/];

function split(text: string, max: number, level: number): string[] {
  if (text.length <= max) return [text];
  if (level >= BREAKS.length) {
    const out: string[] = [];
    for (let i = 0; i < text.length; i += max) out.push(text.slice(i, i + max));
    return out;
  }
  const parts = text.split(BREAKS[level]).filter((p) => p.trim());
  if (parts.length < 2) return split(text, max, level + 1);
  const out: string[] = [];
  let cur = "";
  for (const part of parts) {
    const joined = cur ? `${cur} ${part}` : part;
    if (joined.length <= max) {
      cur = joined;
      continue;
    }
    if (cur) out.push(cur);
    if (part.length <= max) cur = part;
    else {
      const pieces = split(part, max, level + 1);
      out.push(...pieces.slice(0, -1));
      cur = pieces.at(-1) ?? "";
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function speechChunks(text: string, max = SPEECH_CHUNK_CHARS): string[] {
  const t = text.trim();
  return t ? split(t, max, 0).map((c) => c.trim()).filter(Boolean) : [];
}

/**
 * The JSON object inside a model's answer: the whole text, or the part between the first `{` and
 * the last `}` (models often wrap JSON in prose or a code fence). Returns undefined when there is
 * none or it does not parse to an object.
 */
export function extractJsonObject(text) {
  if (typeof text !== "string") return undefined;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return undefined;
  try {
    const value = JSON.parse(text.slice(start, end + 1));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Markers around the machine-readable part of a prompt, so the offline model can read it back. */
export const DATA_OPEN = "<<<DATA";
export const DATA_CLOSE = "DATA>>>";

export function dataBlock(value) {
  return `${DATA_OPEN}\n${JSON.stringify(value, null, 2)}\n${DATA_CLOSE}`;
}

export function readDataBlock(text) {
  const start = text.indexOf(DATA_OPEN);
  const end = text.indexOf(DATA_CLOSE, start);
  if (start === -1 || end === -1) return undefined;
  try {
    return JSON.parse(text.slice(start + DATA_OPEN.length, end));
  } catch {
    return undefined;
  }
}

/** Cuts `text` to `max` characters, marking the cut. */
export function clip(text, max) {
  const value = String(text ?? "");
  return value.length <= max ? value : `${value.slice(0, max)}\n[... ${value.length - max} more characters cut]`;
}

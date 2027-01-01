import { textNodes } from "./document";

/** Maps a nonempty document selection to the unchanged source-text coordinate. */
export function selectionOffset(doc: Document): number | undefined {
  const selection = doc.getSelection();
  if (!selection?.rangeCount || !selection.toString().trim()) return;
  const range = selection.getRangeAt(0);
  let offset = 0;
  for (const node of textNodes(doc)) {
    if (node === range.startContainer) return offset + range.startOffset;
    if (range.comparePoint(node, 0) === 0) return offset;
    offset += node.length;
  }
}

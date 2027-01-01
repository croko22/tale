/**
 * Dev-only query predicate for the reader states gallery.
 *
 * The gallery is reachable at `?gallery` during development (`bun run dev`).
 * `src/index.tsx` guards the dynamic import with `import.meta.env.DEV` as the
 * first operand of the condition, so production builds fold the branch away
 * before the import is created and the gallery module is not emitted (a
 * build check greps `dist` for its markers).
 */
export function isGalleryRequest(search: string): boolean {
  return new URLSearchParams(search).has("gallery");
}

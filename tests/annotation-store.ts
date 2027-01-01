import type { Annotation, HighlightColor, NewAnnotation } from "../src/bindings";

/** The library's highlight commands in memory, for reader harnesses without Tauri. */
export function annotationStore(saved: Annotation[] = []) {
  let next = 1;
  const store = {
    saved,
    /** When set, every write is refused with this message. */
    refuse: undefined as string | undefined,
    commands: {
      annotations: () => structuredClone(store.saved),
      add_annotation: ({ annotation }: { annotation: NewAnnotation }) => {
        const made = { id: next++, bookId: 1, createdAt: 1, updatedAt: 1, ...annotation };
        store.saved.push(made);
        return structuredClone(made);
      },
      update_annotation: (change: { id: number; color: HighlightColor; note: string }) => {
        const found = store.saved.find(({ id }) => id === change.id);
        return structuredClone(Object.assign(found ?? {}, change));
      },
      remove_annotation: ({ id }: { id: number }) => {
        store.saved = store.saved.filter((item) => item.id !== id);
        return null;
      },
    } as Record<string, (args: never) => unknown>,
    run(command: string, args: unknown) {
      if (store.refuse && command !== "annotations")
        throw { kind: "database", message: store.refuse };
      return store.commands[command](args as never);
    },
  };
  return store;
}

import { createSignal } from "solid-js";
import {
  type Annotation,
  type AppError,
  commands,
  type HighlightColor,
  type NewAnnotation,
} from "../bindings";
import { errorMessage } from "../library";
import type { Passage } from "./passage";

/** The durable commands for the highlights of one book. */
export type AnnotationGateway = {
  list: (book: number) => Promise<Annotation[]>;
  add: (book: number, annotation: NewAnnotation) => Promise<Annotation>;
  update: (id: number, color: HighlightColor, note: string) => Promise<Annotation>;
  remove: (id: number) => Promise<unknown>;
};

type Response<T> = { status: "ok"; data: T } | { status: "error"; error: AppError };

async function unwrap<T>(result: Promise<Response<T>>): Promise<T> {
  const response = await result;
  if (response.status === "error") throw response.error;
  return response.data;
}

const desktopGateway: AnnotationGateway = {
  list: (book) => unwrap(commands.annotations(book)),
  add: (book, annotation) => unwrap(commands.addAnnotation(book, annotation)),
  update: (id, color, note) => unwrap(commands.updateAnnotation(id, color, note)),
  remove: (id) => unwrap(commands.removeAnnotation(id)),
};

export type Annotations = ReturnType<typeof createAnnotations>;

/**
 * Highlights and notes of the open book. Every change is saved before it is
 * shown, so what is on the page is always in the library. The actions resolve to
 * whether they were saved, and leave the reason in `error`.
 */
export function createAnnotations(book: number, gateway: AnnotationGateway = desktopGateway) {
  const [items, setItems] = createSignal<Annotation[]>([]);
  const [error, setError] = createSignal<string>();
  const [lastColor, setLastColor] = createSignal<HighlightColor>("yellow");

  async function attempt(work: () => Promise<void>, fallback: string): Promise<boolean> {
    setError(undefined);
    try {
      await work();
      return true;
    } catch (cause) {
      setError(errorMessage(cause, fallback));
      return false;
    }
  }

  void attempt(async () => {
    const saved = await gateway.list(book);
    // A highlight made while the saved ones were loading is already in the list.
    setItems((made) => [
      ...saved.filter(({ id }) => !made.some((item) => item.id === id)),
      ...made,
    ]);
  }, "Your highlights could not be loaded.");

  return {
    items,
    error,
    /** The colour a note gets when its passage has none yet. */
    lastColor,
    add: (passage: Passage, color: HighlightColor, note = "") =>
      attempt(async () => {
        const made = await gateway.add(book, { ...passage, color, note });
        setLastColor(color);
        setItems((current) => [...current, made]);
      }, "The highlight could not be saved."),
    update: (annotation: Annotation, change: { color?: HighlightColor; note?: string }) =>
      attempt(async () => {
        const saved = await gateway.update(
          annotation.id,
          change.color ?? annotation.color,
          change.note ?? annotation.note,
        );
        setLastColor(saved.color);
        setItems((current) => current.map((item) => (item.id === saved.id ? saved : item)));
      }, "The change could not be saved."),
    remove: (annotation: Annotation) =>
      attempt(async () => {
        await gateway.remove(annotation.id);
        setItems((current) => current.filter((item) => item.id !== annotation.id));
      }, "The highlight could not be removed."),
  };
}

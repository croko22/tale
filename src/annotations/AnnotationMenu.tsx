import { Menu } from "@ark-ui/solid/menu";
import { Popover } from "@ark-ui/solid/popover";
import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import type { Annotation, HighlightColor } from "../bindings";
import { Icon } from "../components/ui/Icon";
import { DISMISS_POPOVERS } from "../components/ui/popover";
import { copyText } from "./clipboard";
import type { Annotations } from "./createAnnotations";
import { COLORS, type Passage } from "./passage";
import "./annotations.css";

/** What a right click in a book acts on. Coordinates are those of the window. */
export type PassageRequest = {
  point: { x: number; y: number };
  /** Box of the passage, which the note is placed beside. */
  box: { x: number; y: number; width: number; height: number };
  passage: Passage;
  /** The highlight under the pointer. */
  existing?: Annotation;
  /** Starts narration at the passage, where it can. */
  listen?: () => void;
  /** Drops the browser selection, which would hide the new color. */
  deselect?: () => void;
  /** Gets the keyboard back when everything is closed. */
  focus?: () => HTMLElement | null | undefined;
};

/** Ark moves the focus in when something opens, not when it starts out open. */
function afterMount() {
  const [mounted, setMounted] = createSignal(false);
  onMount(() => setMounted(true));
  return mounted;
}

/**
 * Menu for one passage, then the note box when that is what was chosen. Mount it
 * keyed by the request: a right click elsewhere is a new menu.
 */
export function AnnotationMenu(props: {
  request: PassageRequest;
  annotations: Annotations;
  onClose: () => void;
}) {
  const { request, annotations } = props;
  const { passage, existing } = request;
  const [writing, setWriting] = createSignal(false);
  const mounted = afterMount();

  async function paint(color: HighlightColor) {
    request.deselect?.();
    props.onClose();
    if (existing) await annotations.update(existing, { color });
    else await annotations.add(passage, color);
  }

  function choose(action: string) {
    if (action === "note") {
      request.deselect?.();
      setWriting(true);
      return;
    }
    props.onClose();
    if (action === "listen") request.listen?.();
    if (action === "copy") void copyText(passage.quote);
    if (action === "remove" && existing) void annotations.remove(existing);
  }

  onCleanup(() => {
    // Whoever pressed something else already has the focus; otherwise it is lost.
    queueMicrotask(() => {
      if (document.activeElement === document.body) request.focus?.()?.focus();
    });
  });
  onMount(() => {
    // A press inside the book frame cannot reach this document by itself.
    const dismiss = () => {
      if (!writing()) props.onClose();
    };
    document.addEventListener(DISMISS_POPOVERS, dismiss);
    onCleanup(() => document.removeEventListener(DISMISS_POPOVERS, dismiss));
  });

  return (
    <Show
      when={!writing()}
      fallback={<NoteBox request={request} annotations={annotations} onClose={props.onClose} />}
    >
      <Menu.Root
        open={mounted()}
        positioning={{
          strategy: "fixed",
          placement: "bottom-start",
          getAnchorRect: () => ({ ...request.point, width: 0, height: 0 }),
        }}
        aria-label="Passage"
        onOpenChange={({ open }) => {
          if (!open && !writing()) props.onClose();
        }}
        onSelect={({ value }) => choose(value)}
      >
        <Menu.Positioner>
          <Menu.Content class="passage-menu">
            <Show when={existing?.note}>{(note) => <p class="passage-note">{note()}</p>}</Show>
            <Menu.RadioItemGroup
              class="passage-colors"
              aria-label="Highlight color"
              value={existing?.color}
              onValueChange={({ value }) => void paint(value as HighlightColor)}
            >
              <For each={COLORS}>
                {(color) => (
                  <Menu.RadioItem
                    class="passage-color"
                    value={color}
                    aria-label={`Highlight ${color}`}
                    title={`Highlight ${color}`}
                    style={{ "--swatch": `var(--mark-${color})` }}
                  >
                    <Show when={existing?.color === color}>
                      <Icon name="check" size={14} />
                    </Show>
                  </Menu.RadioItem>
                )}
              </For>
            </Menu.RadioItemGroup>
            <Menu.Item class="passage-item" value="note">
              <Icon name="note" size={18} /> {existing?.note ? "Edit note" : "Add note"}
            </Menu.Item>
            <Show when={request.listen}>
              <Menu.Item class="passage-item" value="listen">
                <Icon name="headphones" size={18} /> Read from here
              </Menu.Item>
            </Show>
            <Menu.Item class="passage-item" value="copy">
              <Icon name="copy" size={18} /> Copy
            </Menu.Item>
            <Show when={existing}>
              <Menu.Item class="passage-item passage-remove" value="remove">
                <Icon name="trash" size={18} />{" "}
                {existing?.note ? "Remove highlight and note" : "Remove highlight"}
              </Menu.Item>
            </Show>
          </Menu.Content>
        </Menu.Positioner>
      </Menu.Root>
    </Show>
  );
}

/**
 * The note of one passage. Leaving the box saves what was written, like closing a
 * notebook; only Cancel discards it. A failed save keeps the box and its text.
 */
function NoteBox(props: {
  request: PassageRequest;
  annotations: Annotations;
  onClose: () => void;
}) {
  const { request, annotations } = props;
  const { passage, existing } = request;
  const [text, setText] = createSignal(existing?.note ?? "");
  const [saving, setSaving] = createSignal(false);
  const mounted = afterMount();
  let field: HTMLTextAreaElement | undefined;
  let settled = false;

  /** Saves what changed and reports whether the box may close. */
  async function save(): Promise<boolean> {
    const note = text().trim();
    if (note === (existing?.note ?? "")) return true;
    return existing
      ? annotations.update(existing, { note })
      : annotations.add(passage, annotations.lastColor(), note);
  }

  async function finish() {
    if (settled || saving()) return;
    setSaving(true);
    settled = await save();
    setSaving(false);
    if (settled) props.onClose();
    else field?.focus();
  }

  function cancel() {
    settled = true;
    props.onClose();
  }

  onMount(() => {
    const leave = () => void finish();
    document.addEventListener(DISMISS_POPOVERS, leave);
    onCleanup(() => {
      document.removeEventListener(DISMISS_POPOVERS, leave);
      // Closing the book is leaving the box too.
      if (!settled && !saving()) void save();
    });
  });

  return (
    <Popover.Root
      open={mounted()}
      initialFocusEl={() => field ?? null}
      positioning={{
        strategy: "fixed",
        placement: "bottom-start",
        getAnchorRect: () => request.box,
      }}
      onOpenChange={({ open }) => {
        if (!open) void finish();
      }}
    >
      <Popover.Positioner>
        <Popover.Content class="note-box" aria-label="Note">
          <blockquote>{passage.quote}</blockquote>
          <textarea
            ref={field}
            aria-label="Note"
            placeholder="Write a note…"
            maxLength={10_000}
            rows={4}
            value={text()}
            onInput={(event) => setText(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
              event.preventDefault();
              void finish();
            }}
          />
          <Show when={annotations.error()}>
            {(message) => (
              <p class="note-error" role="alert">
                {message()}
              </p>
            )}
          </Show>
          <div class="note-actions">
            <button type="button" class="text-button" onClick={cancel}>
              Cancel
            </button>
            <button
              type="button"
              class="primary-button"
              disabled={saving()}
              onClick={() => void finish()}
            >
              Save
            </button>
          </div>
        </Popover.Content>
      </Popover.Positioner>
    </Popover.Root>
  );
}

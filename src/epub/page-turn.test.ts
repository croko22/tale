import { afterEach, describe, expect, it, vi } from "vitest";
import { bindPageTurns } from "./page-turn";

afterEach(() => document.body.replaceChildren());

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing test document content");
  return value;
}

function setup() {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const doc = required(frame.contentDocument);
  doc.body.innerHTML = "<p>Selectable book text</p>";
  const turn = vi.fn();
  bindPageTurns(doc, turn);
  const click = (x: number, init: MouseEventInit = {}) =>
    required(doc.querySelector("p")).dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, clientX: x, ...init }),
    );
  return { doc, turn, click };
}

describe("book page interactions", () => {
  it("turns left/right using the visible iframe viewport, not the column scroll width", () => {
    const { doc, turn, click } = setup();
    Object.defineProperty(doc.body, "scrollWidth", { value: 12000 });
    click(10);
    click(required(doc.defaultView).innerWidth / 2);
    click(required(doc.defaultView).innerWidth - 10);
    expect(turn.mock.calls).toEqual([[-1], [1], [1]]);
  });

  it("ignores non-primary, modified, repeated and already handled clicks", () => {
    const { doc, turn, click } = setup();
    for (const init of [
      { button: 1 },
      { button: 2 },
      { ctrlKey: true },
      { metaKey: true },
      { shiftKey: true },
      { altKey: true },
      { detail: 0 },
      { detail: 2 },
    ])
      click(900, init);
    required(doc.querySelector("p")).addEventListener("click", (event) => event.preventDefault());
    click(900);
    expect(turn).not.toHaveBeenCalled();
  });

  it("preserves interactive descendants and continues blocking book link navigation", () => {
    const { doc, turn } = setup();
    for (const html of [
      '<a href="#chapter"><span>Link</span></a>',
      "<button><span>Button</span></button>",
      "<form><label>Label</label><input /></form>",
      "<textarea>Text</textarea>",
      "<select><option>Choice</option></select>",
      "<summary>Summary</summary>",
      '<div contenteditable="true"><span>Edit</span></div>',
      '<div role="button"><span>Control</span></div>',
    ]) {
      doc.body.innerHTML = html;
      const target = required(doc.body.querySelector("span,label,textarea,option,summary"));
      const event = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        detail: 1,
        clientX: 900,
      });
      target.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(html.startsWith("<a"));
    }
    expect(turn).not.toHaveBeenCalled();
  });

  it("keeps selected text and drag gestures from turning, including selection collapse", () => {
    const { doc, turn, click } = setup();
    const text = required(required(doc.querySelector("p")).firstChild);
    const selection = required(doc.getSelection());
    const range = doc.createRange();
    range.selectNodeContents(text);
    selection.addRange(range);
    click(900);
    const down = () =>
      doc.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 900 }));
    down();
    selection.removeAllRanges();
    click(900);
    down();
    doc.body.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 930 }));
    click(900);
    down();
    doc.body.dispatchEvent(new Event("pointercancel", { bubbles: true }));
    click(900);
    expect(turn).not.toHaveBeenCalled();
    down();
    click(900);
    expect(turn.mock.calls).toEqual([[1]]);
  });

  it("preserves iframe arrow/page shortcuts without intercepting form editing or modifiers", () => {
    const { doc, turn } = setup();
    for (const key of ["ArrowLeft", "PageUp", "ArrowRight", "PageDown"]) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      doc.body.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
    doc.body.innerHTML = "<textarea>Editable text</textarea>";
    const edit = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      bubbles: true,
      cancelable: true,
    });
    required(doc.querySelector("textarea")).dispatchEvent(edit);
    expect(edit.defaultPrevented).toBe(false);
    doc.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "PageDown", ctrlKey: true, bubbles: true }),
    );
    expect(turn.mock.calls).toEqual([[-1], [-1], [1], [1]]);
  });
});

describe("sentence selection routing", () => {
  function setupSelect() {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const doc = required(frame.contentDocument);
    doc.body.innerHTML = "<p>One sentence here. Another follows.</p>";
    const turn = vi.fn();
    const select = vi.fn();
    // jsdom has no layout; emulate one character rect on the first "s".
    const node = required(required(doc.querySelector("p")).firstChild);
    const rangeCtor = (doc.defaultView?.Range ?? Range) as typeof Range;
    Object.defineProperty(rangeCtor.prototype, "getClientRects", {
      configurable: true,
      value(this: Range) {
        if (this.startContainer === node && this.startOffset === 4)
          return [
            { left: 10, top: 10, right: 20, bottom: 20, width: 10, height: 10, x: 10, y: 10 },
          ];
        return [];
      },
    });
    bindPageTurns(doc, turn, select);
    return { doc, turn, select, node };
  }

  function clickNode(node: Node, x: number, y: number, init: MouseEventInit = {}) {
    node.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        detail: 1,
        button: 0,
        clientX: x,
        clientY: y,
        ...init,
      }),
    );
  }

  it("routes a primary unmodified text hit to selection, not page turn", () => {
    const { turn, select, node } = setupSelect();
    clickNode(node, 15, 15);
    expect(select).toHaveBeenCalledWith(4);
    expect(turn).not.toHaveBeenCalled();
  });

  it("keeps whitespace hits turning and never selecting", () => {
    const { turn, select, node } = setupSelect();
    clickNode(node, 500, 500); // no character rect there
    expect(select).not.toHaveBeenCalled();
    expect(turn).toHaveBeenCalledTimes(1);
  });

  it("preserves modified, non-primary, repeated, prevented, interactive and drag clicks", () => {
    const { turn, select, node } = setupSelect();
    for (const init of [
      { button: 1 },
      { button: 2 },
      { ctrlKey: true },
      { metaKey: true },
      { shiftKey: true },
      { altKey: true },
      { detail: 0 },
      { detail: 2 },
    ] as MouseEventInit[]) {
      clickNode(node, 15, 15, init);
    }
    // already-handled click
    node.addEventListener("click", (event) => event.preventDefault(), { once: true });
    clickNode(node, 15, 15);
    expect(select).not.toHaveBeenCalled();
    expect(turn).not.toHaveBeenCalled();
  });

  it("does not select on a drag gesture", () => {
    const { turn, select, node } = setupSelect();
    node.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 15, clientY: 15 }));
    node.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 60, clientY: 15 }));
    clickNode(node, 15, 15);
    expect(select).not.toHaveBeenCalled();
    expect(turn).not.toHaveBeenCalled();
  });

  it("does not select when a text selection is active", () => {
    const { doc, turn, select, node } = setupSelect();
    const selection = required(doc.getSelection());
    const range = doc.createRange();
    range.selectNodeContents(node);
    selection.addRange(range);
    clickNode(node, 15, 15);
    expect(select).not.toHaveBeenCalled();
    expect(turn).not.toHaveBeenCalled();
  });

  it("keeps turning text clicks for the two-argument callers of the shared seam", () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const doc = required(frame.contentDocument);
    doc.body.innerHTML = "<p>One sentence here.</p>";
    const turn = vi.fn();
    const node = required(required(doc.querySelector("p")).firstChild);
    const rangeCtor = (doc.defaultView?.Range ?? Range) as typeof Range;
    Object.defineProperty(rangeCtor.prototype, "getClientRects", {
      configurable: true,
      value(this: Range) {
        if (this.startContainer === node && this.startOffset === 4)
          return [
            { left: 10, top: 10, right: 20, bottom: 20, width: 10, height: 10, x: 10, y: 10 },
          ];
        return [];
      },
    });
    bindPageTurns(doc, turn);
    clickNode(node, 15, 15);
    expect(turn.mock.calls).toEqual([[-1]]);
  });
});

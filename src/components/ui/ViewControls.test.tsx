import { fireEvent, render, screen } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "solid-js";
import { describe, expect, it } from "vitest";
import { createAppearance } from "../../primitives/createAppearance";
import { DISMISS_POPOVERS } from "./popover";
import { ViewControls } from "./ViewControls";

function setup(
  options: Partial<ComponentProps<typeof ViewControls>> = { text: { disabled: false } },
) {
  const look = createAppearance({ theme: "sepia" });
  render(() => <ViewControls appearance={look} {...options} />);
  return look;
}

describe("view controls", () => {
  it("keeps settings hidden until the named icon button opens a nonmodal popover", async () => {
    const look = setup();
    const trigger = screen.getByRole("button", { name: "Appearance" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    expect(trigger.textContent).toBe("");
    expect(trigger.querySelector("svg")).not.toBeNull();
    expect(screen.queryByRole("slider")).toBeNull();
    expect(screen.queryByRole("group", { name: "Theme" })).toBeNull();

    await fireEvent.click(trigger);
    const panel = screen.getByRole("dialog", { name: "Appearance" });
    expect(panel).not.toHaveAttribute("aria-modal", "true");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger).toHaveAttribute("aria-controls", panel.id);
    expect(screen.getByRole("slider", { name: "Text size" })).toHaveFocus();
    expect(screen.getByRole("group", { name: "Theme" })).toBeInTheDocument();
    expect([look.readerFont(), look.theme()]).toEqual([18, "sepia"]);

    await fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each(["{Enter}", " "])("opens with keyboard %s and restores focus on Escape", async (key) => {
    setup();
    const user = userEvent.setup();
    const trigger = screen.getByRole("button", { name: "Appearance" });
    trigger.focus();
    await user.keyboard(key);
    expect(screen.getByRole("slider", { name: "Text size" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveFocus();
  });

  it("closes on Escape from anywhere and on a book-frame interaction", async () => {
    setup();
    const trigger = screen.getByRole("button", { name: "Appearance" });
    await fireEvent.click(trigger);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveFocus();

    await fireEvent.click(trigger);
    document.dispatchEvent(new Event(DISMISS_POPOVERS));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("keeps the existing text-size bounds and sends updates without closing", async () => {
    const look = setup();
    await fireEvent.click(screen.getByRole("button", { name: "Appearance" }));
    const size = screen.getByRole("slider", { name: "Text size" });
    expect(size).toHaveValue("18");
    expect(size).toHaveAttribute("min", "12");
    expect(size).toHaveAttribute("max", "32");
    expect(size).toHaveAttribute("step", "1");
    for (const value of ["12", "24", "32"]) {
      await fireEvent.input(size, { target: { value } });
      expect(look.readerFont()).toBe(Number(value));
    }
    expect(look.theme()).toBe("sepia");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("reuses all three theme choices and reflects controlled font and theme updates", async () => {
    setup();
    await fireEvent.click(screen.getByRole("button", { name: "Appearance" }));
    for (const name of ["Light theme", "Dark theme", "Sepia theme"]) {
      const choice = screen.getByRole("button", { name });
      await fireEvent.click(choice);
      expect(choice).toHaveAttribute("aria-pressed", "true");
    }
    await fireEvent.input(screen.getByRole("slider"), { target: { value: "22" } });
    expect(screen.getByRole("slider")).toHaveValue("22");
    expect(screen.getByText("22 px")).toBeInTheDocument();
  });

  it("preserves separate font and theme availability while pages are busy", async () => {
    setup({ text: { disabled: false }, themeDisabled: true });
    await fireEvent.click(screen.getByRole("button", { name: "Appearance" }));
    expect(screen.getByRole("slider")).toBeEnabled();
    expect(screen.getByRole("button", { name: "Dark theme" })).toBeDisabled();
  });

  it("disables text size until a page is available", async () => {
    setup({ text: { disabled: true }, themeDisabled: true });
    await fireEvent.click(screen.getByRole("button", { name: "Appearance" }));
    expect(screen.getByRole("slider")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Dark theme" })).toBeDisabled();
  });

  it("dismisses outside without changing settings or trapping keyboard focus", async () => {
    const look = setup();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Appearance" }));
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(screen.getByRole("button", { name: "Appearance" })).toHaveFocus();
    await user.click(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect([look.readerFont(), look.theme()]).toEqual([18, "sepia"]);
  });

  it("offers page colours only where there are PDF pages", async () => {
    const look = setup({ pages: true });
    await fireEvent.click(screen.getByRole("button", { name: "Appearance" }));
    expect(screen.queryByRole("slider")).toBeNull();
    const original = screen.getByRole("checkbox", { name: "Keep the PDF's own page colors" });
    expect(original).not.toBeChecked();
    await fireEvent.click(original);
    expect(look.originalPages()).toBe(true);
  });

  it("leaves out window controls the web shell cannot honour", async () => {
    setup();
    await fireEvent.click(screen.getByRole("button", { name: "Appearance" }));
    expect(screen.queryByRole("group", { name: "Interface size" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Full screen" })).toBeNull();
  });
});

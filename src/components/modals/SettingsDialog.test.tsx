import { render, screen } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { createNarration, type NarrationGateway } from "../../audio/narration";
import { SettingsDialog } from "./SettingsDialog";

async function setup(setVolumeLimit: NarrationGateway["setVolumeLimit"]) {
  const gateway = {
    listen: async () => () => undefined,
    providers: async () => [],
    settings: async () => ({ volume: 1.8, volumeLimit: 2 }),
    setVolumeLimit,
  } as unknown as NarrationGateway;
  const onClose = vi.fn();
  const narration = createNarration({ gateway });
  await narration.loadProviders();
  render(() => <SettingsDialog narration={narration} onClose={onClose} />);
  return { narration, onClose, user: userEvent.setup() };
}

it("offers the three limits and saves the chosen one", async () => {
  const save = vi.fn(async () => undefined);
  const { narration, onClose, user } = await setup(save);
  const group = screen.getByRole("group", { name: "Maximum volume" });
  expect(group).toHaveAccessibleDescription(/can damage your hearing/);
  expect(screen.getAllByRole("radio").map((r) => r.closest("label")?.textContent)).toEqual([
    "100%",
    "150%",
    "200%",
  ]);
  expect(screen.getByRole("radio", { name: "200%" })).toBeChecked();

  await user.click(screen.getByRole("radio", { name: "150%" }));
  expect(save).toHaveBeenCalledWith(1.5);
  expect(screen.getByRole("radio", { name: "150%" })).toBeChecked();
  expect(narration.volume()).toBe(1.5);

  await user.click(screen.getByRole("button", { name: "Close" }));
  expect(onClose).toHaveBeenCalled();
});

it("says so and goes back when the choice cannot be saved", async () => {
  const { user } = await setup(async () => {
    throw new Error("The library is read-only.");
  });
  await user.click(screen.getByRole("radio", { name: "100%" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("The library is read-only.");
  expect(screen.getByRole("radio", { name: "200%" })).toBeChecked();
});

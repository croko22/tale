import { commands } from "../bindings";

type CommandResult<T> = { status: "ok"; data: T } | { status: "error"; error: unknown };

/** Resolves a typed command result, matching the reader's IPC handling. */
async function unwrap<T>(result: Promise<CommandResult<T>>): Promise<T> {
  const outcome = await result;
  if (outcome.status === "error") throw outcome.error;
  return outcome.data;
}

/**
 * The typed byte source the PDF renderer needs, with Tauri kept outside the
 * renderer so it can be exercised without the desktop host.
 */
export type PdfSourceGateway = {
  /** Returns the original PDF bytes for one active library record. */
  readSource: (id: number) => Promise<number[] | ArrayBuffer>;
};

export const commandPdfSourceGateway: PdfSourceGateway = {
  readSource: (id) => unwrap(commands.readPdfSource(id)),
};

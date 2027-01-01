import { PdfDocumentSession } from "../src/pdf/document";

/**
 * Browser harness for the packaged PDF.js auxiliary files.
 *
 * It opens a fixture PDF through the production {@link PdfDocumentSession}, so
 * the fetch of CMaps, standard fonts, ICC data and decoder resources comes from
 * the same renderer path the reader and the first-page cover use. The result is
 * exposed on `window.pdfResourcesHarness` for the Playwright spec.
 */

type HarnessOutcome =
  | { status: "pending" }
  | {
      status: "ok";
      pageCount: number;
      text: string;
      inked: number;
      renderError: string | null;
    }
  | { status: "error"; error: string };

declare global {
  interface Window {
    pdfResourcesHarness: HarnessOutcome;
  }
}

window.pdfResourcesHarness = { status: "pending" };

/** Counts pixels that carry an opaque, non-white color on the page canvas. */
function countInkedPixels(canvas: HTMLCanvasElement): number {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("The harness canvas has no 2D context.");
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  let inked = 0;
  for (let index = 0; index < data.length; index += 4) {
    if (
      data[index + 3] > 0 &&
      (data[index] < 240 || data[index + 1] < 240 || data[index + 2] < 240)
    ) {
      inked += 1;
    }
  }
  return inked;
}

async function run(): Promise<void> {
  try {
    const response = await fetch("/fixture.pdf");
    if (!response.ok) throw new Error(`The fixture responded with ${response.status}.`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const session = await PdfDocumentSession.open(bytes);
    try {
      const runs = await session.pageRuns(1);
      const text = runs.map((run) => run.str).join("");

      const canvas = document.createElement("canvas");
      const textLayer = document.createElement("div");
      document.body.append(canvas, textLayer);

      let inked = 0;
      let renderError: string | null = null;
      try {
        await session.renderPage(1, canvas, textLayer, 612);
        inked = countInkedPixels(canvas);
      } catch (error) {
        renderError = error instanceof Error ? error.message : String(error);
      }

      window.pdfResourcesHarness = {
        status: "ok",
        pageCount: session.pageCount,
        text,
        inked,
        renderError,
      };
    } finally {
      await session.destroy();
    }
  } catch (error) {
    window.pdfResourcesHarness = {
      status: "error",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

void run();

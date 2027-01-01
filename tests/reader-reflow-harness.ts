import type { Book_Serialize } from "../src/bindings";
import { sectionText } from "../src/epub/document";
import { EpubLayout } from "../src/epub/layout";
import { EpubSession } from "../src/epub/session";

const stage = document.createElement("div");
stage.style.cssText = "position:relative;width:620px;height:440px";
document.body.append(stage);
const bytes = Array.from(new Uint8Array(await (await fetch("/fixture.epub")).arrayBuffer()));
const book: Book_Serialize = {
  id: 1,
  contentHash: "reflow-fixture",
  format: "epub",
  path: "fixture.epub",
  title: "Reflow fixture",
  author: null,
  coverPath: null,
  favorite: false,
  status: "reading",
  addedAt: 1,
  updatedAt: 1,
  available: true,
  progress: null,
};
const layout = new EpubLayout(stage);
await layout.open(bytes, "light", 18);
await layout.finish();

// The claim lives in the session, so repagination goes through the session.
const claimStage = document.createElement("div");
claimStage.style.cssText =
  "position:absolute;left:-10000px;top:0;width:620px;height:440px;overflow:hidden";
document.body.append(claimStage);
const session = new EpubSession(
  {
    read: async () => bytes,
    save: async () => undefined,
    flush: async () => undefined,
  },
  () => new EpubLayout(claimStage),
  {
    showPage: () => undefined,
    showBusy: () => undefined,
    showError: (cause) => {
      throw cause;
    },
    clearError: () => undefined,
  },
);
await session.open(book, "light", 18);

async function openPartly(section: number) {
  const id = layout.sources().at(section)?.id;
  const partly = new EpubLayout(claimStage);
  return { layout: partly, first: await partly.open(bytes, "light", 18, id) };
}

Object.assign(window, {
  readerReflow: { layout, session, stage, claimStage, sectionText, openPartly },
});

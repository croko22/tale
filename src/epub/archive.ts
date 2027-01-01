import { EPUB } from "foliate-js/epub.js";
import { BlobReader, BlobWriter, configure, TextWriter, ZipReader } from "foliate-js/vendor/zip.js";
import { sanitizeSection } from "./document";

/** Use Foliate's package/resource parser without its script-enabled paginator. */
export async function openArchive(bytes: number[] | ArrayBuffer) {
  configure({ useWebWorkers: false });
  const zip = new ZipReader(new BlobReader(new Blob([new Uint8Array(bytes)])));
  let book: EPUB | undefined;
  const frameUrls: string[] = [];
  try {
    const entries = new Map((await zip.getEntries()).map((entry) => [entry.filename, entry]));
    book = await new EPUB({
      loadText: async (name) => (await entries.get(name)?.getData(new TextWriter())) ?? null,
      loadBlob: async (name) => (await entries.get(name)?.getData(new BlobWriter())) ?? null,
      getSize: (name) => entries.get(name)?.uncompressedSize ?? 0,
    }).init();
    if (
      book.rendition.layout === "pre-paginated" ||
      book.resources.spine.some(
        (item) =>
          item.linear !== "no" && item.properties?.includes("rendition:layout-pre-paginated"),
      )
    )
      throw new Error("Fixed-layout EPUBs are not supported yet.");
    const svgSections = new Set(
      book.resources.manifest
        .filter(
          (item) =>
            item.mediaType === "image/svg+xml" &&
            book?.sections.some((section) => section.id === item.href),
        )
        .map((item) => item.href),
    );
    const svgDocuments = new Map<string, Promise<string>>();
    book.transformTarget.addEventListener("load", (event) => {
      const detail = (event as CustomEvent<{ isScript: boolean; allow: boolean }>).detail;
      if (detail.isScript) detail.allow = false;
    });
    book.transformTarget.addEventListener("data", (event) => {
      const detail = (
        event as CustomEvent<{
          data: string | Blob | Promise<string | Blob>;
          type: string;
          name: string;
        }>
      ).detail;
      if (/html/.test(detail.type)) {
        detail.data = Promise.resolve(detail.data).then(async (data) =>
          sanitizeSection(typeof data === "string" ? data : await data.text()),
        );
        detail.type = "text/html";
      } else if (svgSections.has(detail.name)) {
        const markup = Promise.resolve(detail.data).then(async (data) =>
          typeof data === "string" ? data : await data.text(),
        );
        svgDocuments.set(detail.name, markup);
        detail.data = markup;
      }
    });
    const sections = book.sections
      .filter((section) => section.linear !== "no")
      .map((section) => {
        if (!svgSections.has(section.id)) return section;
        return {
          ...section,
          load: async () => {
            await section.load();
            const markup = await svgDocuments.get(section.id);
            if (!markup) throw new Error("The EPUB cover could not be rendered.");
            // Inline the rewritten SVG so its embedded book resources still load.
            const url = URL.createObjectURL(
              new Blob([sanitizeSection(markup)], { type: "text/html" }),
            );
            frameUrls.push(url);
            return url;
          },
        };
      });
    if (
      !sections.length ||
      sections.length > 512 ||
      new Set(sections.map((s) => s.id)).size !== sections.length
    )
      throw new Error("This EPUB has an unsupported reading order.");
    const current = book;
    return {
      sections,
      destroy: async () => {
        frameUrls.forEach((url) => {
          URL.revokeObjectURL(url);
        });
        current.destroy();
        await zip.close();
      },
    };
  } catch (error) {
    frameUrls.forEach((url) => {
      URL.revokeObjectURL(url);
    });
    book?.destroy();
    await zip.close();
    throw error;
  }
}

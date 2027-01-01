declare module "foliate-js/epub.js" {
  export type Section = {
    id: string;
    linear?: string;
    load(): Promise<string>;
    unload(): void;
  };
  export class EPUB {
    constructor(loader: {
      loadText(name: string): Promise<string | null>;
      loadBlob(name: string): Promise<Blob | null>;
      getSize(name: string): number;
    });
    init(): Promise<EPUB>;
    sections: Section[];
    rendition: { layout?: string };
    resources: {
      spine: { linear?: string; properties?: string[] }[];
      manifest: { href: string; mediaType: string }[];
    };
    transformTarget: EventTarget;
    destroy(): void;
  }
}

declare module "foliate-js/vendor/zip.js" {
  export function configure(options: { useWebWorkers: boolean }): void;
  export class BlobReader {
    constructor(blob: Blob);
  }
  export class TextWriter {
    private readonly textWriter: never;
  }
  export class BlobWriter {
    private readonly blobWriter: never;
  }
  export type Entry = {
    filename: string;
    uncompressedSize: number;
    getData(writer: TextWriter): Promise<string>;
    getData(writer: BlobWriter): Promise<Blob>;
  };
  export class ZipReader {
    constructor(reader: BlobReader);
    getEntries(): Promise<Entry[]>;
    close(): Promise<void>;
  }
}

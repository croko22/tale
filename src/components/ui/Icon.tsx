const paths = {
  book: "M4 4h6a3 3 0 0 1 2 1 3 3 0 0 1 2-1h6v15h-6a3 3 0 0 0-2 1 3 3 0 0 0-2-1H4V4Zm8 1v15",
  library: "M4 4v16M9 4v16M14 4v16m3-15 4 14",
  reading: "M5 4h14v17l-7-4-7 4V4Z",
  check: "m5 12 4 4L19 6",
  folder: "M3 19V5h6l2 3h10v11H3Z",
  heart: "M20 5a5 5 0 0 0-8 1 5 5 0 0 0-8-1c-5 5 3 11 8 15 5-4 13-10 8-15Z",
  star: "m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9L12 3Z",
  search: "M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z",
  plus: "M12 5v14M5 12h14",
  grid: "M3 3h7v7H3V3Zm11 0h7v7h-7V3ZM3 14h7v7H3v-7Zm11 0h7v7h-7v-7Z",
  list: "M9 5h12M9 12h12M9 19h12M3 5h.01M3 12h.01M3 19h.01",
  arrow: "M5 12h14m-6-6 6 6-6 6",
  back: "M19 12H5m6-6-6 6 6 6",
  headphones: "M4 13v-1a8 8 0 0 1 16 0v1M4 12h3v8H4v-8Zm13 0h3v8h-3v-8Z",
  play: "m9 5 11 7-11 7V5Z",
  pause: "M9 5v14M15 5v14",
  previous: "M5 5v14m14-14-9 7 9 7V5Z",
  next: "M19 5v14M5 5l9 7-9 7V5Z",
  close: "m6 6 12 12M6 18 18 6",
  info: "M12 11v6m0-10h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z",
  appearance: "M3 18 8 6l5 12M4.7 14h6.6M21 18v-7M21 14.5a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
  expand: "M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5",
  shrink: "M4 9h5V4M20 9h-5V4M4 15h5v5M20 15h-5v5",
  note: "M5 4h14v11l-5 5H5V4Zm14 11h-5v5M9 9h6M9 13h3",
  copy: "M9 9h11v11H9V9ZM5 15H4V4h11v1",
  settings:
    "M4 7h10m4 0h2M4 17h2m4 0h10M14 7a2 2 0 1 0 4 0 2 2 0 0 0-4 0ZM6 17a2 2 0 1 0 4 0 2 2 0 0 0-4 0Z",
  trash: "M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3",
} as const;

export type IconName = keyof typeof paths;

export function Icon(props: { name: IconName; size?: number; filled?: boolean }) {
  return (
    <svg
      width={props.size ?? 20}
      height={props.size ?? 20}
      viewBox="0 0 24 24"
      fill={props.filled ? "currentColor" : "none"}
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={paths[props.name]} />
    </svg>
  );
}

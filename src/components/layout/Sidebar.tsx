import { createSignal, createUniqueId, For, onCleanup, Show } from "solid-js";
import type { LibraryFilter } from "../../library";
import { Icon, type IconName } from "../ui/Icon";

export const filters: { id: LibraryFilter; label: string; icon: IconName }[] = [
  { id: "all", label: "All books", icon: "library" },
  { id: "reading", label: "Currently reading", icon: "reading" },
  { id: "completed", label: "Completed", icon: "check" },
  { id: "favorites", label: "Favorites", icon: "heart" },
  { id: "trash", label: "Trash", icon: "trash" },
];

/** Session-local collapsible library navigation with a separate narrow-window choice. */
export function Sidebar(props: {
  activeFilter: LibraryFilter;
  sampleOpen: boolean;
  readerOpen: boolean;
  count: (filter: LibraryFilter) => number;
  onNavigate: (filter: LibraryFilter) => void;
  /** Opens the settings; without it the sidebar offers none. */
  onSettings?: () => void;
}) {
  const navigationId = createUniqueId();
  const narrowViewport = window.matchMedia?.("(max-width: 600px)");
  const [narrow, setNarrow] = createSignal(narrowViewport?.matches ?? false);
  const [wideCollapsed, setWideCollapsed] = createSignal(false);
  const [narrowCollapsed, setNarrowCollapsed] = createSignal(true);
  const collapsed = () => (narrow() ? narrowCollapsed() : wideCollapsed());
  const updateViewport = () => setNarrow(narrowViewport?.matches ?? false);
  narrowViewport?.addEventListener("change", updateViewport);
  onCleanup(() => narrowViewport?.removeEventListener("change", updateViewport));

  function toggleSidebar() {
    if (narrow()) setNarrowCollapsed((value) => !value);
    else setWideCollapsed((value) => !value);
  }

  return (
    <aside class="sidebar" data-collapsed={String(collapsed())} aria-label="Library navigation">
      <div class="brand" role="img" aria-label="tale">
        <img class="brand-mark" src="/tale.svg" alt="" width="32" height="32" />
        <Show when={!collapsed()}>
          <span>
            tale<span class="brand-dot">.</span>
          </span>
        </Show>
      </div>
      <nav id={navigationId} aria-label="Book filters">
        <For each={filters}>
          {(item) => {
            const tooltipId = createUniqueId();
            const [hovered, setHovered] = createSignal(false);
            const [focused, setFocused] = createSignal(false);
            const showTooltip = () => collapsed() && (hovered() || focused());
            const selected = () =>
              props.activeFilter === item.id && !props.sampleOpen && !props.readerOpen;
            return (
              <button
                type="button"
                class="nav-item"
                aria-label={item.label}
                aria-describedby={showTooltip() ? tooltipId : undefined}
                aria-current={selected() ? "true" : undefined}
                classList={{ selected: selected() }}
                onClick={() => props.onNavigate(item.id)}
                onMouseEnter={() => setHovered(true)}
                onMouseLeave={() => setHovered(false)}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    setHovered(false);
                    setFocused(false);
                  }
                }}
              >
                <Icon name={item.icon} />
                <Show when={!collapsed()}>
                  <span class="nav-text">{item.label}</span>
                  <span class="nav-count">{props.count(item.id)}</span>
                </Show>
                <Show when={showTooltip()}>
                  <span class="sidebar-tooltip" role="tooltip" id={tooltipId}>
                    {item.label}
                  </span>
                </Show>
              </button>
            );
          }}
        </For>
      </nav>
      <Show when={props.onSettings}>
        {(open) => (
          <button
            type="button"
            class="sidebar-toggle"
            aria-label="Settings"
            title={collapsed() ? "Settings" : undefined}
            onClick={() => open()()}
          >
            <Icon name="settings" />
            <Show when={!collapsed()}>
              <span>Settings</span>
            </Show>
          </button>
        )}
      </Show>
      <button
        type="button"
        class="sidebar-toggle"
        aria-label={collapsed() ? "Expand sidebar" : "Collapse sidebar"}
        aria-expanded={!collapsed()}
        aria-controls={navigationId}
        onClick={toggleSidebar}
      >
        <Icon name={collapsed() ? "next" : "previous"} />
        <Show when={!collapsed()}>
          <span>Collapse</span>
        </Show>
      </button>
    </aside>
  );
}

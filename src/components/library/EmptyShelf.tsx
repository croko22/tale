import { Show } from "solid-js";
import { Icon, type IconName } from "../ui/Icon";

/** Configurable empty/search-miss state shared by the imported and sample shelves. */
export function EmptyShelf(props: {
  class?: string;
  icon: IconName;
  iconSize?: number;
  title: string;
  message: string;
  action?: { label: string; icon?: IconName; onClick: () => void };
}) {
  return (
    <div class={`empty-state${props.class ? ` ${props.class}` : ""}`}>
      <Icon name={props.icon} size={props.iconSize ?? 30} />
      <h3>{props.title}</h3>
      <p>{props.message}</p>
      <Show when={props.action}>
        {(action) => (
          <button type="button" class="text-button" onClick={() => action().onClick()}>
            {action().label}{" "}
            <Show when={action().icon}>{(icon) => <Icon name={icon()} size={17} />}</Show>
          </button>
        )}
      </Show>
    </div>
  );
}

/* @refresh reload */
import { render } from "solid-js/web";
import App from "./App";
import { isGalleryRequest } from "./dev/gallery-gate";

const root = document.getElementById("root");

if (!root) {
  throw new Error("Root element #root was not found");
}

// The static DEV operand must stay first: production builds fold this branch
// away before the dynamic import is created, so the gallery module is not
// emitted (see the exclusion check in docs/dev-gallery.md).
if (import.meta.env.DEV && isGalleryRequest(window.location.search)) {
  void import("./dev/gallery").then(({ mountGallery }) => mountGallery(root));
} else {
  render(() => <App />, root);
}

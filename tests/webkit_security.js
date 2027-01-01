(async () => {
  if (window.__securityProbeRunning) return new Promise(() => {});
  window.__securityProbeRunning = true;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const wait = async (predicate) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (predicate()) return;
      await sleep(50);
    }
    throw new Error("Security harness timed out");
  };
  const results = [];
  const check = (name, pass, evidence = {}) => results.push({ name, pass, ...evidence });
  await wait(() => window.epubHarness);
  await window.epubHarness.showView();
  await wait(() => /^1 \/ \d+$/.test(document.querySelector("output")?.textContent ?? ""));
  await sleep(2000);
  const frames = [...document.querySelectorAll("iframe")];
  check(
    "actual section URLs are blobs",
    frames.length === 3 && frames.every((frame) => frame.src.startsWith("blob:")),
  );
  for (const [index, frame] of frames.entries()) {
    const doc = frame.contentDocument;
    check(
      `section ${index} reader CSP first`,
      doc.head.firstElementChild?.httpEquiv === "Content-Security-Policy" &&
        doc.head.firstElementChild.content.includes("script-src 'none'"),
    );
    check(
      `section ${index} active elements removed`,
      !doc.querySelector(
        "script,iframe,object,embed,form,input,button,base,meta[http-equiv=refresh]",
      ),
    );
    check(
      `section ${index} event attributes removed`,
      ![...doc.querySelectorAll("*")].some((element) =>
        [...element.attributes].some((attribute) => attribute.name.startsWith("on")),
      ),
    );
    check(
      `section ${index} javascript URI removed`,
      !doc.getElementById("security-js")?.hasAttribute("href"),
    );
  }
  check("publisher code never ran", !window.securityPublisherRan);
  const frame = document.querySelector("iframe.active"),
    doc = frame.contentDocument;
  const violations = [];
  doc.addEventListener("securitypolicyviolation", (event) =>
    violations.push({ directive: event.effectiveDirective, uri: event.blockedURI }),
  );
  const child = URL.createObjectURL(
    new Blob(["<!doctype html><script>parent.parent.securityPublisherRan=true</script>"], {
      type: "text/html",
    }),
  );
  const nested = doc.createElement("iframe");
  nested.src = child;
  doc.body.append(nested);
  let navigationError = "";
  try {
    doc.defaultView.location.href = "javascript:parent.securityPublisherRan=true";
  } catch (error) {
    navigationError = String(error);
  }
  const script = doc.createElement("script");
  script.textContent = "parent.securityPublisherRan=true";
  doc.body.append(script);
  const externalCode = URL.createObjectURL(
    new Blob(["parent.securityPublisherRan=true"], { type: "text/javascript" }),
  );
  const external = doc.createElement("script");
  external.src = externalCode;
  doc.body.append(external);
  const before = doc.URL;
  for (const id of ["security-js", "security-data", "security-blob"]) {
    const link = doc.getElementById(id);
    if (!link) throw new Error(`Missing ${id}`);
    if (id === "security-blob") link.href = child;
    const event = new doc.defaultView.MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      detail: 1,
    });
    link.dispatchEvent(event);
    check(
      `${id} navigation cancelled`,
      event.defaultPrevented && frame.contentDocument.URL === before,
    );
  }
  await sleep(700);
  check(
    "nested blob document blocked",
    violations.some((event) => event.directive === "frame-src"),
    { violations },
  );
  check(
    "javascript and inserted inline/blob scripts blocked",
    violations.some((event) => event.directive.startsWith("script-src")) &&
      !window.securityPublisherRan &&
      frame.contentDocument.URL === before,
    { violations, navigationError },
  );
  const bounds = frame.getBoundingClientRect();
  window.webkit.messageHandlers.epubTest.postMessage(
    JSON.stringify({
      native: true,
      x: bounds.x + bounds.width * 0.85,
      y: bounds.y + bounds.height - 12,
    }),
  );
  await sleep(1000);
  check("host page callback runs", /^2 \/ \d+$/.test(document.querySelector("output").textContent));
  URL.revokeObjectURL(child);
  URL.revokeObjectURL(externalCode);
  return { ok: results.every((result) => result.pass), checks: results.length, results };
})().then(
  (result) => window.webkit.messageHandlers.epubTest.postMessage(JSON.stringify(result)),
  (error) =>
    window.webkit.messageHandlers.epubTest.postMessage(
      JSON.stringify({ ok: false, error: String(error), stack: error.stack }),
    ),
);

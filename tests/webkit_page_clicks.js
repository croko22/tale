(async () => {
  if (window.__nativeProbeRunning) return new Promise(() => {});
  window.__nativeProbeRunning = true;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const wait = async (predicate) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (predicate()) return;
      await sleep(50);
    }
    throw new Error("Native reader readiness timeout");
  };
  await wait(() => window.epubHarness);
  await window.epubHarness.showView();
  await wait(() => /^1 \/ \d+$/.test(document.querySelector("output")?.textContent ?? ""));
  // GTK's initial window allocation can trigger an asynchronous reader reflow.
  await sleep(2000);
  const results = [];
  const check = (name, pass, evidence = {}) => results.push({ name, pass, ...evidence });
  const counter = () => Number.parseInt(document.querySelector("output").textContent, 10);
  const native = async (request) => {
    window.webkit.messageHandlers.epubTest.postMessage(
      JSON.stringify({ native: true, ...request }),
    );
    await sleep(1000);
  };
  const point = (side, text = false) => {
    const frame = document.querySelector("iframe.active");
    const bounds = frame.getBoundingClientRect();
    const doc = frame.contentDocument;
    if (text) {
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent.trim()) continue;
        for (let offset = 0; offset < node.length; offset += 3) {
          const range = doc.createRange();
          range.setStart(node, offset);
          range.setEnd(node, Math.min(offset + 1, node.length));
          const rect = range.getBoundingClientRect();
          if (
            rect.x > doc.defaultView.innerWidth * 0.55 &&
            rect.right < doc.defaultView.innerWidth - 30 &&
            rect.y > 30 &&
            rect.bottom < bounds.height - 30
          )
            return { x: bounds.x + rect.x + 2, y: bounds.y + rect.y + rect.height / 2 };
        }
      }
      throw new Error("No visible text for native click");
    }
    // Real whitespace, not a fixed fraction that may land on a sentence.
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    const range = doc.createRange();
    const width = doc.defaultView.innerWidth;
    const min = side === "left" ? 0 : width / 2;
    const max = side === "left" ? width / 2 : width;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent.trim()) continue;
      for (let offset = 0; offset < node.length; offset++) {
        if (!/\s/.test(node.data[offset])) continue;
        range.setStart(node, offset);
        range.setEnd(node, offset + 1);
        const rect = range.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        if (x > min + 4 && x < max - 4 && y > 30 && y < bounds.height - 30)
          return { x: bounds.x + x, y: bounds.y + y };
      }
    }
    throw new Error("No visible whitespace for native click");
  };
  const click = async (name, side, expected, text = false) => {
    await native(point(side, text));
    check(name, counter() === expected, { page: counter(), expected });
  };
  await click("right whitespace", "right", 2);
  await click("left whitespace", "left", 1);
  // Approved change: a primary unmodified click on sentence text selects the
  // exact source sentence and no longer turns the page.
  await native(point("right", true));
  const selected = document
    .querySelector("iframe.active")
    .contentDocument.querySelector("mark.tale-selected");
  const selectedText = selected?.textContent?.trim() ?? "";
  check(
    "right text selects without turning",
    counter() === 1 && selectedText.length > 0 && selectedText.length < 400,
    { page: counter(), selected: selectedText },
  );
  await click("left after text", "left", 1);
  await native({ ...point("right", true), drag: true });
  const selection = String(document.querySelector("iframe.active").contentDocument.getSelection());
  check("drag selects without turning", Boolean(selection) && counter() === 1, {
    selection,
    page: counter(),
  });
  await click("selection clearing does not turn", "right", 1);
  await click("click after selection cleared turns", "right", 2);
  for (const [key, expected] of [
    ["Left", 1],
    ["Right", 2],
    ["Page_Up", 1],
    ["Page_Down", 2],
  ]) {
    await native({ key });
    check(`native key ${key}`, counter() === expected, { page: counter() });
  }
  const frame = document.querySelector("iframe.active");
  const doc = frame.contentDocument;
  check(
    "sandbox navigation restrictions",
    frame.sandbox.contains("allow-scripts") &&
      frame.sandbox.contains("allow-same-origin") &&
      !frame.sandbox.contains("allow-popups") &&
      !frame.sandbox.contains("allow-top-navigation"),
  );
  check("publisher fixture sanitized", !doc.querySelector("script") && !window.bookScriptRan);
  const violations = [];
  doc.addEventListener("securitypolicyviolation", (event) =>
    violations.push({ directive: event.effectiveDirective, blockedURI: event.blockedURI }),
  );
  const script = doc.createElement("script");
  script.textContent = "parent.publisherProbeExecuted = true";
  doc.body.append(script);
  const image = doc.createElement("img");
  image.setAttribute("onerror", "parent.publisherProbeExecuted = true");
  image.src = "data:image/png;base64,invalid";
  doc.body.append(image);
  const remote = doc.createElement("img");
  remote.src = "https://remote.invalid/native-probe";
  doc.body.append(remote);
  await sleep(700);
  check(
    "publisher code blocked",
    !window.publisherProbeExecuted &&
      violations.some((event) => event.directive.startsWith("script-src")),
    { violations },
  );
  check(
    "remote image blocked",
    violations.some(
      (event) =>
        event.directive === "img-src" && event.blockedURI === "https://remote.invalid/native-probe",
    ),
  );
  const popup = doc.defaultView.open("about:blank", "nativeProbePopup");
  check("popup blocked", !popup);
  popup?.close();
  await click("events still work after security probes", "left", 1);
  return { ok: results.every((result) => result.pass), checks: results.length, results };
})().then(
  (result) => window.webkit.messageHandlers.epubTest.postMessage(JSON.stringify(result)),
  (error) =>
    window.webkit.messageHandlers.epubTest.postMessage(
      JSON.stringify({ ok: false, error: String(error), stack: error.stack }),
    ),
);

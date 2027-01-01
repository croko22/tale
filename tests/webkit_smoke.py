"""Exercise EPUB pagination in the system WebKitGTK with ephemeral storage.

Run from the repository root with /usr/bin/python3 tests/webkit_smoke.py.
Requires the desktop's GTK/WebKit2 introspection packages and an available display.
Only synthetic books are used; no Tauri profile or application database is opened.
"""

import json
import pathlib
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from epub_fixture import fixture

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("WebKit2", "4.1")
from gi.repository import GLib, Gtk, WebKit2  # noqa: E402


def main(epub_bytes=None, script_override=None, scratch=None, native_input=None):
    if not Gtk.init_check()[0]:
        raise RuntimeError("A GTK display is required for the native WebKit smoke test")
    scratch = pathlib.Path(scratch or tempfile.mkdtemp(prefix="epub-native-", dir="/tmp/opencode"))
    print(f"Scratch retained: {scratch}", flush=True)
    root = pathlib.Path(__file__).resolve().parent.parent
    with socket.socket() as reservation:
        reservation.bind(("127.0.0.1", 0))
        port = reservation.getsockname()[1]
    config = scratch / "vite.config.mjs"
    plugin = root / "node_modules/vite-plugin-solid/dist/esm/index.mjs"
    config.write_text(
        f"import solid from {json.dumps(str(plugin))}; export default {{"
        f"root:{json.dumps(str(root))},plugins:[solid()],"
        f"cacheDir:{json.dumps(str(scratch / 'vite-cache'))},"
        "server:{hmr:false,watch:{ignored:['**/src-tauri/**']}}};"
    )
    log = (scratch / "vite.log").open("w")
    server = subprocess.Popen([
        "bun", str(root / "node_modules/vite/bin/vite.js"), "--config", str(config),
        "--configLoader", "native", "--host", "127.0.0.1", "--port", str(port), "--strictPort",
    ], cwd=root, stdout=log, stderr=log)
    http = None
    try:
        for _ in range(100):
            if server.poll() is not None:
                raise RuntimeError("Owned Vite process exited; inspect vite.log (port may be occupied)")
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{port}", timeout=1).close()
                break
            except (urllib.error.URLError, TimeoutError, ConnectionError):
                time.sleep(0.1)
        else:
            raise RuntimeError("Vite did not start")

        epub = fixture() if epub_bytes is None else epub_bytes
        policy = json.loads((root / "src-tauri/tauri.conf.json").read_text())["app"]["security"]["devCsp"]
        csp = "; ".join(f"{name} {value}" for name, value in policy.items())

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                if self.path == "/fixture.epub":
                    data, kind = epub, "application/epub+zip"
                elif self.path == "/epub-native":
                    data = b'<!doctype html><html><body><script type="module" src="/tests/epub-harness.tsx"></script></body></html>'
                    kind = "text/html"
                else:
                    try:
                        with urllib.request.urlopen(f"http://127.0.0.1:{port}" + self.path, timeout=15) as response:
                            data = response.read()
                            kind = response.headers.get("Content-Type", "application/javascript")
                    except urllib.error.URLError:
                        self.send_error(502)
                        return
                self.send_response(200)
                self.send_header("Content-Type", kind)
                self.send_header("Content-Security-Policy", csp)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=http.serve_forever, daemon=True).start()
        loop = GLib.MainLoop()
        outcome = {"ok": False, "error": "Native smoke timed out"}
        manager = WebKit2.UserContentManager()
        manager.register_script_message_handler("epubTest")

        def received(_, result):
            value = result.get_js_value() if hasattr(result, "get_js_value") else result
            message = json.loads(value.to_string())
            if "native" in message and native_input:
                try:
                    native_input(view, message)
                except Exception as error:
                    outcome.update(ok=False, error=str(error))
                    loop.quit()
                return
            outcome.clear()
            outcome.update(message)
            loop.quit()

        manager.connect("script-message-received::epubTest", received)
        view = WebKit2.WebView(web_context=WebKit2.WebContext.new_ephemeral(), user_content_manager=manager)
        window = Gtk.Window()
        window.set_default_size(1000, 800)
        window.add(view)
        window.show_all()
        script = script_override or """
        (async () => {
          const wait = async predicate => {
            for(let i=0;i<300;i++){if(predicate())return;await new Promise(r=>setTimeout(r,50));}
            throw new Error('Harness did not become ready');
          };
          const check = (value, message) => { if(!value) throw new Error(message); };
          await wait(() => window.epubHarness);
          const h = window.epubHarness;
          let state = await h.open();
          check(state.total>3, 'Expected physical pages across three sections');
          let doc = document.querySelector('iframe.active').contentDocument;
          check(doc.querySelectorAll('p').length===2, 'Original paragraphs were split');
          check(doc.querySelector('em'), 'Emphasis was lost');
          check(!doc.querySelector('script') && !window.bookScriptRan, 'Book script executed');
          await h.turn(1); state=await h.turn(1);
          const anchor=JSON.stringify(state.anchor), count=h.saves.length;
          const changed=await h.reflow(26);
          check(changed.total>state.total, 'Font/viewport reflow did not repaginate');
          check(JSON.stringify(changed.anchor)===anchor && h.saves.length===count, 'Reflow overwrote saved text');
          const saved=h.saves[h.saves.length-1];
          await h.close();
          const restored=await h.open({locator:saved[1],locatorVersion:saved[2],sentenceIndex:saved[3],updatedAt:1});
          check(JSON.stringify(restored.anchor)===anchor, 'Exact source restoration failed');
          await h.close();
          let refused=false;
          try{await h.open({locator:'chapter:0',locatorVersion:1,sentenceIndex:20,updatedAt:1});}catch{refused=true;}
          await h.close();
          check(refused && h.saves.length===count, 'Rejected checkpoint changed progress');
          state=await h.open();
          while(state.page<state.total) state=await h.turn(1);
          check(state.chapter===2, 'Full-book traversal did not reach the final section');
          await h.close();
          await h.showView();
          await wait(()=>/^1 \\/ \\d+$/.test(document.querySelector('output')?.textContent??''));
          const next=document.querySelector('[aria-label="Next page"]');
          check(next && !next.disabled, 'Next page is unavailable'); next.click();
          await wait(()=>/^2 \\/ \\d+$/.test(document.querySelector('output')?.textContent??''));
          return {ok:true,total:restored.total,checks:9};
        })().then(result=>window.webkit.messageHandlers.epubTest.postMessage(JSON.stringify(result)),
        error=>window.webkit.messageHandlers.epubTest.postMessage(JSON.stringify({ok:false,error:String(error),stack:error.stack})));
        """

        def loaded(_, event):
            if event == WebKit2.LoadEvent.FINISHED:
                view.evaluate_javascript(script, -1, None, None, None, None, None)

        view.connect("load-changed", loaded)
        view.load_uri(f"http://127.0.0.1:{http.server_port}/epub-native")
        timeout = GLib.timeout_add_seconds(90, lambda: (loop.quit(), False)[1])
        loop.run()
        GLib.source_remove(timeout)
        window.destroy()
        print(json.dumps(outcome), flush=True)
        if not outcome["ok"]:
            raise RuntimeError(outcome.get("error", "Native smoke failed"))
    finally:
        if http:
            http.shutdown()
        server.terminate()
        server.wait(timeout=15)
        print(f"Owned Vite {server.pid} stopped ({server.returncode})", flush=True)
        log.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"FAIL: {error}", file=sys.stderr)
        sys.exit(1)

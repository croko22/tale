"""Native pointer/keyboard EPUB regression in an owned nested Xwayland display.

Run /usr/bin/python3 -B tests/webkit_page_clicks.py from the repository root.
Requires WebKitGTK introspection, Xwayland, xdotool, and a Wayland display.
Never opens the user's Tale profile or sends input to their desktop display.
"""

import json
import os
import pathlib
import select
import subprocess
import sys
import tempfile


def child(scratch, security=False):
    import gi

    gi.require_version("GdkX11", "3.0")
    from gi.repository import GdkX11  # noqa: F401 -- registers get_xid
    from webkit_smoke import main

    def native_input(view, request):
        def run(*arguments):
            subprocess.run(["xdotool", *arguments], check=True, timeout=5)

        if "key" in request:
            if request["key"] not in {"Left", "Right", "Page_Up", "Page_Down"}:
                raise ValueError("Unexpected fixture key")
            run("key", request["key"])
            return
        xid = str(view.get_window().get_xid())
        x, y = round(request["x"]), round(request["y"])
        run("mousemove", "--window", xid, str(x), str(y))
        if request.get("drag"):
            run("mousedown", "1")
            try:
                run("mousemove", "--window", xid, str(x + 90), str(y))
            finally:
                run("mouseup", "1")
        else:
            run("click", "1")

    script_path = pathlib.Path(__file__).with_suffix(".js")
    epub_bytes = None
    if security:
        from webkit_security_fixture import fixture
        epub_bytes = fixture()
        script_path = script_path.with_name("webkit_security.js")
    main(epub_bytes=epub_bytes, script_override=script_path.read_text(), scratch=scratch, native_input=native_input)


def main(security=False):
    scratch = pathlib.Path(tempfile.mkdtemp(prefix="tale-native-clicks-", dir="/tmp/opencode"))
    print(f"Scratch retained: {scratch}", flush=True)
    with (scratch / "xwayland.log").open("w") as log:
        read_fd, write_fd = os.pipe()
        display = subprocess.Popen([
            "Xwayland", "-displayfd", str(write_fd), "-geometry", "1000x800", "-ac",
            "-nolisten", "tcp", "-noreset",
        ], pass_fds=(write_fd,), stdout=log, stderr=log)
        os.close(write_fd)
        try:
            if not select.select([read_fd], [], [], 8)[0]:
                raise RuntimeError("Nested Xwayland display unavailable")
            number = os.read(read_fd, 64).decode().strip()
            if not number.isdecimal():
                raise RuntimeError("Nested Xwayland failed; inspect xwayland.log")
            env = dict(os.environ, DISPLAY=":" + number, GDK_BACKEND="x11",
                       PYTHONDONTWRITEBYTECODE="1", TMPDIR=str(scratch),
                       XDG_CACHE_HOME=str(scratch / "cache"))
            process = subprocess.Popen([
                sys.executable, "-B", str(pathlib.Path(__file__).resolve()), "--child", str(scratch),
                "security" if security else "clicks",
            ], env=env)
            try:
                return process.wait(timeout=105)
            finally:
                if process.poll() is None:
                    process.terminate()
                    process.wait(timeout=10)
                print(f"Owned native runner {process.pid} stopped ({process.returncode})", flush=True)
        finally:
            os.close(read_fd)
            if display.poll() is None:
                display.terminate()
            display.wait(timeout=10)
            print(f"Owned Xwayland {display.pid} stopped ({display.returncode})", flush=True)


if __name__ == "__main__":
    try:
        if len(sys.argv) == 4 and sys.argv[1] == "--child" and sys.argv[3] in {"security", "clicks"}:
            child(pathlib.Path(sys.argv[2]), security=sys.argv[3] == "security")
        elif len(sys.argv) == 2 and sys.argv[1] == "--security":
            sys.exit(main(security=True))
        elif len(sys.argv) == 1:
            sys.exit(main())
        else:
            raise ValueError("Usage: webkit_page_clicks.py [--security]")
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}), file=sys.stderr)
        sys.exit(1)

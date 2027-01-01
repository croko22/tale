"""Publisher-supplied, safe-sized security corpus through the real EPUB loader."""
import io
import zipfile
from epub_fixture import fixture as original


def fixture():
    output = io.BytesIO()
    attack = '''<meta http-equiv="refresh" content="0;url=data:text/html,escaped"/>
    <meta http-equiv="Content-Security-Policy" content="script-src * 'unsafe-inline'"/>
    <base href="https://invalid.invalid/"/>
    <script>parent.securityPublisherRan = true</script>
    <script src="publisher.js"></script>
    <img src="data:image/png;base64,invalid" onerror="parent.securityPublisherRan=true"/>
    <iframe srcdoc="&lt;script&gt;parent.parent.securityPublisherRan=true&lt;/script&gt;"></iframe>
    <object data="publisher.svg"></object>
    <form action="javascript:parent.securityPublisherRan=true"><button>Submit</button></form>
    <a id="security-js" href="java&#x0a;script:parent.securityPublisherRan=true">JavaScript link</a>
    <a id="security-data" href="data:image/svg+xml,&lt;svg xmlns='http://www.w3.org/2000/svg' onload='parent.securityPublisherRan=true'/&gt;">Data document link</a>
    <a id="security-blob" href="#before">Blob link</a>
    <svg xmlns="http://www.w3.org/2000/svg" onload="parent.securityPublisherRan=true"><foreignObject><script>parent.securityPublisherRan=true</script></foreignObject><text>Safe SVG text</text></svg>
    <details open="open" ontoggle="parent.securityPublisherRan=true"><summary>Details</summary>Text</details>'''
    with zipfile.ZipFile(io.BytesIO(original())) as source, zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as target:
        for item in source.infolist():
            data = source.read(item.filename)
            if item.filename == "content.opf":
                data = data.replace(b'href="section3.xhtml" media-type="application/xhtml+xml"', b'href="section3.xhtml" media-type="image/svg+xml"')
                data = data.replace(b'</manifest>', b'<item id="publisher-js" href="publisher.js" media-type="text/javascript"/><item id="publisher-svg" href="publisher.svg" media-type="image/svg+xml"/></manifest>')
            elif item.filename == "section3.xhtml":
                data = b'<svg xmlns="http://www.w3.org/2000/svg" onload="parent.securityPublisherRan=true"><script>parent.securityPublisherRan=true</script><foreignObject><iframe srcdoc="escaped"/></foreignObject><text x="10" y="30">SVG spine security</text></svg>'
            elif item.filename.startswith("section"):
                data = data.replace(b'</h1>', b'</h1>' + attack.encode())
            target.writestr(item.filename, data)
        target.writestr("publisher.js", "parent.securityPublisherRan = true;")
        target.writestr("publisher.svg", '<svg xmlns="http://www.w3.org/2000/svg" onload="parent.securityPublisherRan=true"><script>parent.securityPublisherRan=true</script></svg>')
    return output.getvalue()

"""Static checks for the self-contained HTML handoff gallery (adapters/review-formats.html)."""
import re
from html.parser import HTMLParser
from pathlib import Path

GALLERY = Path(__file__).resolve().parents[2] / "adapters" / "review-formats.html"
SECTIONS = ["plan", "code-review", "design", "prototype", "diagram", "deck", "research", "report", "editor"]
# Hooks the script drives in each section: (attribute, value or None for "any"), minimum count.
HOOKS = {
    "plan": [(("data-option", None), 3), (("id", "plan-detail"), 1)],
    "code-review": [(("data-note", None), 3), (("id", "review-filter"), 1), (("id", "review-note"), 1)],
    "design": [(("data-variant", None), 3), (("id", "design-preview"), 1), (("id", "design-spec"), 1)],
    "prototype": [(("data-screen", None), 3), (("id", "proto-back"), 1), (("id", "proto-next"), 1)],
    "diagram": [(("data-node", None), 4), (("data-edge", None), 4), (("id", "node-detail"), 1)],
    "deck": [(("data-slide", None), 3), (("id", "deck-prev"), 1), (("id", "deck-next"), 1), (("id", "deck-count"), 1)],
    "research": [(("data-depth", None), 2), (("data-depth-panel", None), 2), (("id", "research-lead"), 1)],
    "report": [(("data-status", None), 3), (("id", "report-filter"), 1), (("id", "report-count"), 1)],
    "editor": [(("id", "editor-form"), 1), (("id", "editor-export"), 1), (("id", "editor-output"), 1), (("id", "editor-copy"), 1)],
}


class Gallery(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.elements, self.sections, self.scripts, self.styles = [], [], [], []
        self._stack, self._raw, self._button, self.text = [], None, None, []

    def handle_starttag(self, tag, attrs):
        a = {k: (v if v is not None else "") for k, v in attrs}
        if tag == "section":
            self._stack.append(a.get("id"))
            if a.get("id"):
                self.sections.append(a["id"])
        owner = next((s for s in reversed(self._stack) if s), None)
        el = {"tag": tag, "attrs": a, "section": owner, "text": ""}
        self.elements.append(el)
        if tag in ("script", "style"):
            self._raw = (self.scripts if tag == "script" else self.styles)
            self._raw.append("")
        if tag == "button":
            self._button = el

    def handle_endtag(self, tag):
        if tag == "section" and self._stack:
            self._stack.pop()
        if tag in ("script", "style"):
            self._raw = None
        if tag == "button":
            self._button = None

    def handle_data(self, data):
        if self._raw is not None:
            self._raw[-1] += data
            return
        self.text.append(data)
        if self._button is not None:
            self._button["text"] += data


def load():
    parser = Gallery()
    parser.feed(GALLERY.read_text(encoding="utf-8"))
    parser.close()
    return parser


def test_file_is_small_and_self_contained():
    raw = GALLERY.read_bytes()
    assert len(raw) < 100 * 1024
    g = load()
    assert len(g.scripts) == 1 and len(g.styles) == 1
    assert not [e for e in g.elements if e["tag"] in ("link", "iframe", "img", "object", "embed", "base")]
    assert not [e for e in g.elements if e["tag"] == "script" and "src" in e["attrs"]]
    for e in g.elements:
        assert e["attrs"].get("href", "#").startswith("#"), e
        assert "src" not in e["attrs"], e
    text = raw.decode("utf-8")
    assert "http://" not in text and "https://" not in text
    csp = [e for e in g.elements if e["attrs"].get("http-equiv") == "Content-Security-Policy"]
    assert csp and "default-src 'none'" in csp[0]["attrs"]["content"]


def test_no_inline_event_attributes_or_network_apis():
    g = load()
    for e in g.elements:
        assert not [k for k in e["attrs"] if k.startswith("on")], e
    script = g.scripts[0]
    for token in ("fetch(", "XMLHttpRequest", "WebSocket", "EventSource", "sendBeacon", "import(", "localStorage", "window.open"):
        assert token not in script, token


def test_nine_distinct_sections_in_order_with_headings():
    g = load()
    assert g.sections == SECTIONS
    ids = [e["attrs"]["id"] for e in g.elements if "id" in e["attrs"]]
    assert len(ids) == len(set(ids)), "duplicate ids"
    for sid in SECTIONS:
        section = next(e for e in g.elements if e["tag"] == "section" and e["attrs"].get("id") == sid)
        assert section["attrs"].get("aria-labelledby") in ids
        assert any(e["tag"] == "h2" and e["section"] == sid for e in g.elements)
    assert "illustrative" in " ".join(g.text).lower()


def test_each_section_has_functional_controls_wired_in_script():
    g = load()
    script = g.scripts[0]
    for sid, hooks in HOOKS.items():
        inside = [e for e in g.elements if e["section"] == sid]
        for (attr, value), minimum in hooks:
            found = [e for e in inside if attr in e["attrs"] and (value is None or e["attrs"][attr] == value)]
            assert len(found) >= minimum, (sid, attr, value)
            assert (value or attr) in script, (sid, attr, value)
        assert any(e["tag"] == "button" and e["attrs"].get("data-download") == sid for e in inside), sid
    for e in g.elements:
        if e["tag"] == "button":
            assert e["attrs"].get("type") == "button", e
            assert e["text"].strip() or e["attrs"].get("aria-label"), e
    assert "ArrowLeft" in script and "ArrowRight" in script
    assert "addEventListener(\"keydown\"" in script


def test_editor_export_contract():
    g = load()
    script = g.scripts[0]
    named = [e for e in g.elements if e["section"] == "editor" and e["tag"] in ("input", "select") and e["attrs"].get("name")]
    assert len(named) >= 4
    output = next(e for e in g.elements if e["attrs"].get("id") == "editor-output")
    assert output["tag"] == "textarea" and "readonly" in output["attrs"]
    status = next(e for e in g.elements if e["attrs"].get("id") == "editor-status")
    assert status["attrs"].get("role") == "status"
    assert script.count("postMessage") == 1
    assert script.count("utp.export/v1") == 1
    assert "const text = JSON.stringify(" in script and "output.value = text" in script
    assert re.search(
        r'if \(window\.parent !== window\) \{\s*window\.parent\.postMessage\(\{ type: "utp\.export/v1", text \}, "\*"\);',
        script,
    )
    handler = script[script.index('$("#editor-export").addEventListener("click"'):]
    assert handler.index("postMessage") < handler.index("copy.addEventListener")

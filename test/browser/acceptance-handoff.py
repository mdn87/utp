"""Exercise an acceptance handoff through the built CLI and real browser engines.

Run after npm run build with Python Playwright and its Chromium/WebKit installed.
Pass --output DIR to retain screenshots and a JSON report outside the checkout.
"""
import argparse
import json
import os
import re
import subprocess
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / "dist/src/cli/main.js"
BASE = "https://github.com/example/widget/blob/" + "a" * 40 + "/"
EXCERPT = "The sample receipt appeared once."


@contextmanager
def fixture():
    with TemporaryDirectory(prefix="utp-evidence-") as directory:
        root = Path(directory)
        env = {k: v for k, v in os.environ.items() if not k.startswith("UTP_")}
        env.update(UTP_HOME=str(root / "client"), UTP_SESSION="sample-agent",
                   NO_PROXY="localhost,127.0.0.1", no_proxy="localhost,127.0.0.1")
        subprocess.run(["git", "init", "-q"], cwd=root, check=True)

        def cli(*args, stdin=None):
            proc = subprocess.run(["node", str(CLI), *args, "--json"], cwd=root, env=env,
                                  input=stdin, text=True, capture_output=True, timeout=25)
            if proc.returncode:
                raise AssertionError((args[0], proc.returncode, proc.stdout, proc.stderr))
            return json.loads(proc.stdout)

        credential = cli("token", "create", "fixture")["token"]
        with subprocess.Popen(["node", str(CLI), "serve", "--host", "127.0.0.1", "--port", "0"],
                              cwd=root, env=env, stderr=subprocess.PIPE, text=True) as service:
            try:
                line = service.stderr.readline()
                address = re.search(r"http://127\.0\.0\.1:\d+", line)
                assert address, line
                cli("connect", address[0], stdin=credential)
                cli("init", "--name", "Sample receipt")
                (root / "excerpt.txt").write_text(EXCERPT, encoding="utf-8")
                source = cli("attach", "excerpt.txt")["source"]
                evidence = [{"claim": "The send button produced one receipt.", "kind": "observed",
                             "source": ref, "date": "2026-10-12"}
                            for ref in [BASE + "receipt.txt", BASE + "unavailable.txt", source, "local/notes.txt"]]
                card = {"kind": "accept", "question": "Could you leave the page after reading this receipt?",
                        "why_now": "Acceptance keeps the wording. A partial result calls for a clearer receipt.",
                        "level": 2, "level_reason": "The reader judges clarity.", "stakes": {"reversibility": "easy"},
                        "goals": [{"id": "receipt", "goal": "I can tell the message arrived.",
                                   "coverage": "partly_covered", "evidence": evidence}]}
                batch = {"review": {"intent": {"task_title": "Sample receipt", "asked": "Check the receipt.",
                         "doing": "Choose whether the wording needs revision.", "scope_delta": "none"}, "requests": [card]}}
                (root / "batch.json").write_text(json.dumps(batch), encoding="utf-8")
                cli("check", "batch.json")
                review = cli("stage", "batch.json", "--flush")["review_id"]
                yield cli, review, cli("page", review)["url"]
            finally:
                service.terminate()
                service.wait(timeout=10)


def repeat_post(page, fields):
    # Browsers can resubmit the older POST when a preview or validation page is reloaded.
    with page.expect_navigation():
        page.evaluate("""fields => {
            const form = document.createElement('form');
            form.method = 'post';
            for (const [key, value] of fields) {
                const input = document.createElement('input');
                input.name = key; input.value = value; form.append(input);
            }
            document.body.append(form); form.submit();
        }""", fields)


def check_overrides(browser):
    for action in ["hide", "answered_elsewhere", "no_longer_matters"]:
        with fixture() as (cli, review, url):
            page = browser.new_page()
            try:
                page.goto(url)
                page.locator('[name="item-0-0"][value="accepted"]').check()
                override = page.locator(f'[name="action-0"][value="{action}"]')
                override.check()
                page.reload()
                assert override.is_checked()
                page.get_by_role("button", name="Save answers").click()
                page.get_by_role("heading", name="Answers saved").wait_for()
                [card] = cli("show", review)["review"]["items"]
                if action == "hide":
                    assert card["status"] == "hidden" and not card["answer"]
                else:
                    assert card["answer"]["disposition"] == action
                    assert not card["answer"].get("items")
            finally:
                page.close()


def exercise(browser, engine, width, js, output):
    with fixture() as (cli, review, url):
        context = browser.new_context(viewport={"width": width, "height": 844}, has_touch=width == 390,
                                      java_script_enabled=js, accept_downloads=False)
        try:
            # Resolve only these synthetic GitHub URLs. No private repository or identity is involved.
            context.route(BASE + "receipt.txt", lambda route: route.fulfill(
                status=200, content_type="text/plain", body="Source available"))
            context.route(BASE + "unavailable.txt", lambda route: route.fulfill(
                status=404, content_type="text/plain", body="Source unavailable"))
            page = context.new_page()
            page.goto(url)
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), "Horizontal overflow"
            origin_card = cli("resume", review)["cards"][0]
            assert origin_card.get("answer") is None
            if output:
                page.screenshot(path=output / f"{engine}-{width}-{'js' if js else 'html'}.png")
            choice = page.locator('input[name="item-0-0"][value="partly"]')
            note = page.locator('[name="note-0"]')
            choice.check()
            note.fill("Please clarify when I can leave.")
            external = page.get_by_role("link", name=re.compile(r"receipt\.txt on GitHub"))
            with page.expect_popup() as popup:
                if width == 390:
                    external.tap()
                else:
                    external.focus()
                    external.press("Enter")
            child = popup.value
            assert child.locator("body").inner_text() == "Source available"
            assert child.evaluate("window.opener === null")
            child.close()
            page.locator("summary").filter(has_text="more sources").click()
            for title, expected in [("unavailable.txt on GitHub", "Source unavailable"), ("Open excerpt.txt", EXCERPT)]:
                anchor = page.get_by_role("link", name=re.compile(re.escape(title)))
                with page.expect_popup() as popup:
                    anchor.focus()
                    anchor.press("Enter")
                child = popup.value
                assert child.locator("body").inner_text() == expected
                child.close()
            assert page.get_by_text(re.compile("local/notes.txt")).is_visible()
            assert choice.is_checked() and note.input_value().startswith("Please clarify")
            if js:
                page.reload()
                assert choice.is_checked() and note.input_value().startswith("Please clarify")
                page.get_by_role("button", name="Clear unsaved acceptance choices").click()
                assert not choice.is_checked() and not note.input_value()
                page.reload()
                assert not choice.is_checked()
                choice.check()
                note.fill("Please clarify when I can leave.")
            page.get_by_role("button", name="Check combined plan").click()
            page.get_by_text("Nothing is saved yet.", exact=True).wait_for()
            assert cli("show", origin_card["id"])["request"]["answer"] is None
            if engine == "chromium" and width == 390 and js:
                fields = page.locator("#review-form").evaluate("form => [...new FormData(form), ['preview', '1']]")
                note.fill("A newer note after preview.")
                repeat_post(page, fields)
                assert note.input_value() == "A newer note after preview."
                assert not page.locator(".combined-summary").is_visible()
                custom = page.locator('[name="custom-0"]')
                custom.fill("A conflicting custom answer")
                invalid = page.locator("#review-form").evaluate("form => [...new FormData(form)]")
                page.get_by_role("button", name="Save answers").click()
                page.get_by_role("alert").wait_for()
                custom.fill("")
                note.fill("Please clarify when I can leave.")
                repeat_post(page, invalid)
                assert custom.input_value() == "" and note.input_value().startswith("Please clarify")
                page.get_by_role("button", name="Check combined plan").click()
                page.get_by_text("Nothing is saved yet.", exact=True).wait_for()
            page.get_by_role("button", name="Confirm and save").first.click()
            page.get_by_role("heading", name="Answers saved").wait_for()
            saved = cli("resume", review)["cards"][0]
            assert (saved["id"], saved["revision"]) == (origin_card["id"], origin_card["revision"])
            assert saved["needs_takeover"] is False
            assert saved["answer"]["items"] == {"receipt": "partly"}
            record = cli("show", origin_card["id"])["request"]["answer"]
            assert record["note"] == "Please clarify when I can leave."
            if js:
                assert page.evaluate("Object.keys(sessionStorage).filter(k=>k.startsWith('utp:acceptance-draft:')).length") == 0
            page.reload()
            assert cli("show", origin_card["id"])["request"]["answer"] == record
            elapsed = cli("show", review)["review"]["page_response_ms"]
            assert isinstance(elapsed, int) and elapsed >= 0
            return {"engine": engine, "width": width, "javascript": js, "source_statuses": [200, 404],
                    "protected_excerpt": True, "preview_answers": 0, "saved_answers": 1,
                    "returned_revision": saved["revision"], "returned_items": saved["answer"]["items"]}
        finally:
            context.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.output:
        args.output.mkdir(exist_ok=True, parents=True)
    rows = []
    with sync_playwright() as playwright:
        for name in ["chromium", "webkit"]:
            browser = getattr(playwright, name).launch()
            try:
                for width, enabled in [(390, True), (1280, True), (390, False)]:
                    rows.append(exercise(browser, name, width, enabled, args.output))
                    print(json.dumps(rows[-1]), flush=True)
                if name == "chromium":
                    check_overrides(browser)
                    print("Saved all three restored batch actions.", flush=True)
            finally:
                browser.close()
    if args.output:
        (args.output / "browsers.json").write_text(json.dumps(rows, indent=2) + "\n", encoding="utf-8")

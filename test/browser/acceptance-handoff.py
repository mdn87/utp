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
CLI = Path(os.environ.get("UTP_BUILD_DIR", ROOT / "dist")) / "src/cli/main.js"
BASE = "https://github.com/example/widget/blob/" + "a" * 40 + "/"
EXCERPT = "The sample receipt appeared once."


@contextmanager
def fixture(artifact_view=None, editor_bytes=None, requests=None):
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
                         "doing": "Choose whether the wording needs revision.", "scope_delta": "none"}, "requests": requests or [card]}}
                if artifact_view:
                    (root / "editor.html").write_bytes(editor_bytes)
                    card["artifact"] = {"format": "editor", "title": "Edit the loan settings",
                        "source": cli("attach", "editor.html")["source"], "revision": "sample-v1",
                        "generated_at": "2026-10-12T12:00:00Z", "use": "decide"}
                (root / "batch.json").write_text(json.dumps(batch), encoding="utf-8")
                cli("check", "batch.json")
                view_args = ["--view", artifact_view] if artifact_view else []
                review = cli("stage", "batch.json", "--flush", *view_args)["review_id"]
                yield cli, review, cli("page", review)["url"]
            finally:
                service.terminate()
                service.wait(timeout=10)


def check_editor(browser, mode, editor_bytes):
    with fixture(mode, editor_bytes) as (cli, review, url):
        page = browser.new_page(viewport={"width": 390, "height": 844})
        try:
            page.goto(url)
            panel = page.locator("details.review-artifact")
            assert panel.evaluate("e => e.open") == (mode == "auto")
            if mode == "plain":
                assert panel.locator("iframe").get_attribute("src") is None
                panel.locator("summary").click()
            editor = page.frame_locator("iframe").frame_locator("iframe")
            editor.locator('[name="loanDays"]').fill("9")
            editor.locator("#editor-export").click()
            panel.get_by_role("button", name="Add to my note").wait_for()
            editor.locator('[name="loanDays"]').fill("10")
            editor.locator("#editor-export").click()
            note = page.locator('[name="reply-0"]')
            assert note.input_value() == ""
            note.fill("Keep the status.")
            panel.get_by_role("button", name="Add to my note").click()
            assert json.loads(note.input_value().split("\n", 1)[1])["changes"] == {"loanDays": {"from": 7, "to": 9}}
            assert cli("show", review)["review"]["items"][0]["answer"] is None
            page.locator('[name="item-0-0"][value="accepted"]').check()
            page.get_by_role("button", name="Save answers").click()
            page.get_by_role("heading", name="Answers saved").wait_for()
            saved = cli("resume", review)["cards"][0]
            assert saved["revision"] == 1 and saved["answer"]["items"] == {"receipt": "accepted"}
            first, exported = saved["answer"]["note"].split("\n", 1)
            assert first.strip() == "Keep the status."
            assert json.loads(exported)["changes"] == {"loanDays": {"from": 7, "to": 9}}
        finally:
            page.close()


@contextmanager
def gallery_server():
    # Use the shipping renderer and its actual HTTP headers on a disposable loopback port.
    module = (CLI.parents[1] / "server/artifact-html.js").resolve().as_uri()
    script = (
        'import {createServer} from "node:http";'
        f'import {{sendIsolatedHtml,formatGallery}} from {json.dumps(module)};'
        'const server=createServer((req,res)=>sendIsolatedHtml(res,formatGallery(),true));'
        'server.listen(0,"127.0.0.1",()=>console.log(server.address().port));'
    )
    with subprocess.Popen(["node", "--input-type=module", "--eval", script], stdout=subprocess.PIPE, text=True) as service:
        try:
            yield "http://127.0.0.1:" + str(int(service.stdout.readline())) + "/formats"
        finally:
            service.terminate()
            service.wait(timeout=10)


def check_gallery(browser, url, width, output, engine):
    page = browser.new_page(viewport={"width": width, "height": 844}, accept_downloads=True)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    try:
        page.goto(url)
        assert page.locator("main > section").count() == 9
        page.locator('[data-option="queue"]').click()
        assert "Calendar slots" in page.locator("#plan-detail").inner_text()
        page.locator('[data-option="lottery"]').click()
        assert "Sunday draw" in page.locator("#plan-detail").inner_text()
        assert "Proposed fix:" in page.locator("#review-note").inner_text()
        page.locator("#review-next").click()
        assert page.locator('#code-review .code li[data-line="5"].hl').count() == 1
        page.locator('[data-note="n2"]').click()
        assert "time zone" in page.locator("#review-note").inner_text()
        page.locator("#review-filter").check()
        assert "blocking" in page.locator("#review-note").inner_text()
        page.locator('[data-variant="contrast"]').click()
        assert page.locator("#design-preview").get_attribute("data-look") == "contrast"
        page.locator('[data-variant="all"]').click()
        page.locator('[data-case="long"]').click()
        assert page.locator("#design-comparison article:visible").count() == 3
        assert "rotary hammer drill" in page.locator("#design-comparison").inner_text()
        page.locator('[data-case="unavailable"]').click()
        assert "Join waitlist" in page.locator("#design-comparison").inner_text()
        if output:
            page.locator("#design").screenshot(path=output / f"{engine}-design-{width}.png")
        page.get_by_role("radio", name="3 m ladder").check()
        page.locator("#proto-next").click()
        page.locator("#proto-days").select_option("2")
        page.locator("#proto-next").click()
        page.locator("#proto-next").click()
        assert "3 m ladder for 2 days" in page.locator('[data-screen="3"]').inner_text()
        page.locator("#proto-edit-days").click()
        page.locator("#proto-days").select_option("7")
        page.locator("#proto-next").click()
        page.locator("#proto-next").click()
        assert "3 m ladder for 7 days" in page.locator('[data-screen="3"]').inner_text()
        assert "Updated reservation" in page.locator('[data-screen="3"]').inner_text()
        page.locator('[data-node="jobs"]').click()
        assert "Runs hourly" in page.locator("#node-detail").inner_text()
        assert page.locator('[data-edge="db jobs"].journey').count() == 1
        page.locator('#node-detail [data-goto="sms"]').click()
        assert "SMS relay" in page.locator("#node-detail h3").inner_text()
        assert page.locator('[data-edge="db jobs"].journey').count() == 1
        page.locator("#deck-next").click()
        assert "Slide 2" in page.locator("#deck-count").inner_text()
        page.locator("#deck-stage").press("ArrowLeft")
        assert "Slide 1" in page.locator("#deck-count").inner_text()
        page.locator('[data-depth="reasoning"]').click()
        assert page.locator('[data-depth-panel="reasoning"]').is_visible()
        page.locator("#research-lead").fill("48")
        assert "48 h" in page.locator("#research-out").inner_text()
        assert "Low confidence" in page.locator("#research-conf").inner_text()
        assert page.locator("#report-rows tr").first.get_attribute("data-status") == "unknown"
        page.locator("#report-filter").select_option("unknown")
        assert "2 of 5" in page.locator("#report-count").inner_text()
        page.locator('#report-rows tr:visible summary').first.click()
        assert page.locator('#report-rows tr:visible details[open]').count() == 1
        loan_days = page.locator('[name="loanDays"]')
        loan_days.fill("15")
        page.locator("#editor-export").click()
        assert page.locator("#editor-output").input_value() == ""
        loan_days.fill("9")
        page.locator('[name="lateFees"]').check()
        page.locator('#editor-diff [data-revert="lateFees"]').click()
        assert not page.locator('[name="lateFees"]').is_checked()
        page.locator("#editor-export").click()
        assert json.loads(page.locator("#editor-output").input_value())["changes"] == {"loanDays": {"from": 7, "to": 9}}
        page.locator("#editor-reset").click()
        assert page.locator("#editor-output").input_value() == ""
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
        with page.expect_download() as event:
            page.locator('[data-download="editor"]').click()
        with TemporaryDirectory() as directory:
            example = Path(directory) / event.value.suggested_filename
            event.value.save_as(example)
            page.goto(example.as_uri())
            assert page.locator("main > section").count() == 1
            page.locator("#editor-export").click()
            assert json.loads(page.locator("#editor-output").input_value())["changes"] == {}
            assert not errors, errors
            return example.read_bytes()
    finally:
        page.close()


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


def check_mixed_reply(browser, width, javascript):
    shared = {"level": 2, "level_reason": "The next print run can change.", "stakes": {"reversibility": "easy"}}
    steps = [{"id": name, "actor": "reader", "machine": "print desk", "shell": "printer", "command": "Check the " + name,
              "expected_result": "The " + name + " is visible.", "tested": True, "why_person": "Only the reader can see the sheet."}
             for name in ["sheet", "stamp"]]
    cards = [{**shared, "kind": "handoff", "question": "Did both print checks work?",
              "why_now": "The next print run waits for the result.", "steps": steps},
             {**shared, "kind": "choose", "category": "approach", "question": "Which paper should we use?",
              "why_now": "The next print run needs a paper size.", "options": [
                  {"id": "large", "label": "Large", "consequence": "Print a large sheet."},
                  {"id": "small", "label": "Small", "consequence": "Print a small sheet."}]}]
    with fixture(requests=cards) as (cli, review, url):
        page = browser.new_page(viewport={"width": width, "height": 844}, java_script_enabled=javascript)
        try:
            page.goto(url)
            first, second = page.locator(".handoff-step").all()
            first.get_by_role("radio", name="Done as expected").check()
            assert not first.get_by_role("textbox").is_visible()
            second.get_by_role("radio", name="Blocked").check()
            reply = page.locator('[name="reply-1"]')
            page.locator('[name="choice-1"][value="large"]').check()
            reply.fill("Use the first sheet.")
            page.get_by_role("button", name="Save answers").click()
            assert "what blocked step 2" in page.get_by_role("alert").inner_text()
            missing = second.get_by_role("textbox")
            assert missing.get_attribute("aria-invalid") == "true"
            assert first.get_by_role("radio", name="Done as expected").is_checked()
            assert reply.input_value() == "Use the first sheet."
            second.get_by_role("radio", name="Done as expected").check()
            assert not missing.is_visible()
            page.locator('[name="choice-1"][value="__custom__"]').check()
            assert reply.input_value() == "Use the first sheet."
            page.get_by_role("button", name="Save answers").click()
            page.get_by_role("heading", name="Answers saved").wait_for()
            received = [item["answer"] for item in cli("resume", review)["cards"]]
            assert received[0]["items"] == {"sheet": "done", "stamp": "done"}
            assert set(received[0]["details"].values()) == {"I saw the expected result."}
            assert received[1]["custom"] == "Use the first sheet."
            assert not page.get_by_text(re.compile("utp resume ")).is_visible()
        finally:
            page.close()


def check_overrides(browser):
    for action in ["hide", "answered_elsewhere", "no_longer_matters"]:
        with fixture() as (cli, review, url):
            page = browser.new_page()
            try:
                page.goto(url)
                page.locator('[name="item-0-0"][value="accepted"]').check()
                override = page.locator(f'[name="action-0"][value="{action}"]')
                page.get_by_text("Optional feedback and other actions", exact=True).click()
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
            note = page.locator('[name="reply-0"]')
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
                written = page.get_by_role("checkbox", name="Use only my written reply for this card")
                written.check()
                note.fill("")
                invalid = page.locator("#review-form").evaluate("form => [...new FormData(form)]")
                page.get_by_role("button", name="Save answers").click()
                page.get_by_role("alert").wait_for()
                assert note.get_attribute("aria-invalid") == "true" and written.is_checked()
                written.uncheck()
                note.fill("Please clarify when I can leave.")
                repeat_post(page, invalid)
                assert not written.is_checked() and note.input_value().startswith("Please clarify")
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
                check_mixed_reply(browser, 390 if name == "webkit" else 1280, name == "webkit")
                print(f"{name} saved the two-step handoff and the written choice.", flush=True)
                for width, enabled in [(390, True), (1280, True), (390, False)]:
                    rows.append(exercise(browser, name, width, enabled, args.output))
                    print(json.dumps(rows[-1]), flush=True)
                with gallery_server() as url:
                    for width in [390, 1280]:
                        editor = check_gallery(browser, url, width, args.output, name)
                        print(f"{name} exercised nine formats at {width}px and reopened a downloaded editor.", flush=True)
                for mode in ["auto", "plain"]:
                    check_editor(browser, mode, editor)
                    print(f"{name} saved an explicit editor export ({mode}).", flush=True)
                if name == "chromium":
                    check_overrides(browser)
                    print("Saved all three restored batch actions.", flush=True)
            finally:
                browser.close()
    if args.output:
        (args.output / "browsers.json").write_text(json.dumps(rows, indent=2) + "\n", encoding="utf-8")

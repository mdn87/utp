# Optional Windows pickup protection

The regular client has no dependency on a launcher. An operator who already uses Nectan can protect the periodic `pickup run` call. No other command consults this setting. A launch grant lets the poll read the local inbox. It grants no authority over an answer.

Use the broker from `scripts/windows-pickup.py` in this checkout with Windows 11, console Python 3.12 or newer, and a tested Node installation. Build the client normally. Run `python -B test/windows_pickup.py` in addition to the normal tests. Test with a private dummy profile and no real review before enabling. The npm client and the separately pinned broker must match. Treat updates to the local runtime, scripts or command paths as changes requiring another check.

## Installation order

1. Save the existing windowless task action and client. Check that pickup is enabled and that there is only one action, the expected account and a short timeout. Keep the trigger, timeout, working directory and IgnoreNew setting. Confirm the current reminder daemon is already running.
2. Pin the isolated Python console interpreter and the broker script by path and SHA-256 in Nectan. Use source `utp-pickup`. Supply `-I -S -B`, the absolute broker path, absolute node.exe path and absolute CLI main.js path, in that order. The Nectan action uses its GUI helper directly. Never point the timer at a shell.
3. Write `shadow` to `pickup/nectan-mode` under the local UTP home. Enroll in shadow, update the one task action and verify a real scheduled success. A direct command may still poll during shadow. Avoid overlapping launches during this short check. The existing exclusive receipts prevent sending an individual answer twice but overlapping polls can split a batch.
4. Once a scheduled call has succeeded, enroll in enforce mode at a higher revision. Atomically replace the mode file with `enforce`. Verify another automatic success, a refused direct call, rate deferral and ordinary recovery. Verify that the watcher matches the complete task definition. Read per-source receipts for decisions and `pickup/nectan-refusals.log` for recent direct attempts.
5. Roll back by moving the mode file aside first, restoring the previous windowless action and client, and checking the next pickup. An absent file restores ordinary standalone operation. The string `off`, an unreadable file and unexpected contents refuse the poll. Do not revert to a visible console action.

## Limits

The broker receives one proof bound to its process, source, birth and age. It passes the run handle to the CLI and any reminder worker. A private anonymous pipe connects the broker and one CLI process. This protocol assumes a trusted account, installation and local dependencies. Old copies of the client which predate this check can bypass it.

Only the short-lived reminder command runs with Windows child creation restricted. It can use the existing daemon but cannot start another process in the job. If resuming the thread fails after queueing, the warning remains visible as an uncertain delivery. Inspect that receipt before taking action. A disabled inbox finishes normally. A lost reply or 30-second timeout leaves the attempted delivery uncertain. Subsequent unsubmitted work stays retryable. The broker does not terminate a late worker. The inherited lock and Windows job continue to exclude overlapping polls until it exits. The existing scheduler timeout still applies.

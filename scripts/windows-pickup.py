"""Nectan launcher for an opted-in Windows UTP poll. Use isolated Python.

Run only from the pinned descriptor. All payloads run as the current user
with the same run lock. The native proof never leaves the root process.
"""
import ctypes as c
from ctypes import wintypes as w
import json
import os
from pathlib import Path
import re
import subprocess as sp
import sys
import time


def receive():
    """Consume a single poll1 proof before starting a client or reading UTP."""
    lock = w.HANDLE(int(os.environ.pop("NECTAN_POLL_LOCK")))
    pipe = w.HANDLE(int(os.environ.pop("NECTAN_POLL_PROOF")))
    k = c.WinDLL("kernel32", use_last_error=True)
    k.GetCurrentProcess.restype = w.HANDLE
    k.GetTickCount64.restype = c.c_ulonglong
    k.GetProcessTimes.argtypes = [w.HANDLE] + [c.c_void_p] * 4
    flags, member = w.DWORD(), w.BOOL()
    if not (k.GetHandleInformation(lock, c.byref(flags)) and flags.value & 1
            and k.GetFileType(lock) == 1 and k.GetFileType(pipe) == 3
            and k.SetHandleInformation(pipe, 1, 0)
            and k.IsProcessInJob(w.HANDLE(k.GetCurrentProcess()), None, c.byref(member))
            and member.value and not k.GetConsoleWindow()):
        raise ValueError("invalid poll handles")
    times = (c.c_ulonglong * 4)()
    if not k.GetProcessTimes(k.GetCurrentProcess(), *[c.byref(times, 8*i) for i in range(4)]):
        raise ValueError("missing process birth")
    size, buf = w.DWORD(), c.create_string_buffer(256)
    until = time.monotonic() + 2
    while time.monotonic() < until:
        if not k.PeekNamedPipe(pipe, None, 0, None, c.byref(size), None):
            break
        if size.value:
            n = size.value
            if (n > len(buf) or not k.ReadFile(pipe, buf, n, c.byref(size), None)
                    or size.value != n):
                break
            fields = buf.raw[:n].split()
            if (len(fields) == 5 and fields[:4] == [
                b"poll1", b"utp-pickup", str(os.getpid()).encode(), str(times[0]).encode()
            ] and 0 <= k.GetTickCount64() - int(fields[4]) < 10000):
                k.CloseHandle(pipe)
                return lock.value
            break
        time.sleep(.005)
    raise ValueError("invalid proof")


def launch_client(lock, command):
    startup = sp.STARTUPINFO()
    startup.lpAttributeList = {"handle_list": [lock]}
    env = os.environ.copy()
    for key in ("NODE_OPTIONS", "NODE_PATH", "UTP_NECTAN_PIPE"):
        env.pop(key, None)
    env["UTP_NECTAN_PIPE"] = "1"
    return sp.Popen(command, startupinfo=startup, creationflags=sp.CREATE_NO_WINDOW,
                    close_fds=True, cwd=Path.home(), env=env,
                    stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.DEVNULL)


def worker(lock, command, timeout=30):
    """A reminder is a leaf. It can contact a daemon, never start one in this job."""
    import _winapi
    import msvcrt
    import tempfile

    class Startup(c.Structure):
        _fields_ = [
            ("size", w.DWORD), ("reserved", c.c_void_p), ("desktop", c.c_void_p),
            ("title", c.c_void_p), ("position", w.DWORD * 7), ("flags", w.DWORD),
            ("show", w.WORD), ("length", w.WORD), ("data", c.c_void_p),
            ("stdin", w.HANDLE), ("stdout", w.HANDLE), ("stderr", w.HANDLE),
            ("attributes", c.c_void_p),
        ]

    class Info(c.Structure):
        _fields_ = [("process", w.HANDLE), ("thread", w.HANDLE),
                    ("pid", w.DWORD), ("tid", w.DWORD)]

    k = c.WinDLL("kernel32", use_last_error=True)
    size = c.c_size_t()
    k.InitializeProcThreadAttributeList(None, 2, 0, c.byref(size))
    attrs = c.create_string_buffer(size.value)
    if not k.InitializeProcThreadAttributeList(attrs, 2, 0, c.byref(size)):
        raise c.WinError(c.get_last_error())
    # Delete-on-close files avoid blocking the worker on a full output pipe.
    # Only status and the normal queue confirmation are read.
    with open(os.devnull, "rb") as stdin, tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        si, info = Startup(), Info()
        si.size, si.flags, si.attributes = c.sizeof(si), 0x100, c.addressof(attrs)
        handles = [msvcrt.get_osfhandle(f.fileno()) for f in (stdin, out, err)]
        si.stdin, si.stdout, si.stderr = handles
        inherit = (w.HANDLE * 4)(lock, *handles)
        restricted = w.DWORD(1)  # PROCESS_CREATION_CHILD_PROCESS_RESTRICTED
        try:
            for h in handles:
                os.set_handle_inheritable(h, True)
            for key, value in ((0x20002, inherit), (0x2000E, restricted)):
                if not k.UpdateProcThreadAttribute(attrs, 0, key, c.byref(value), c.sizeof(value), None, None):
                    raise c.WinError(c.get_last_error())
            cmd = c.create_unicode_buffer(sp.list2cmdline(command))
            # A restricted console EXE cannot start a new console host. Detach
            # only from the console. No breakaway from the job or run lock.
            if not k.CreateProcessW(str(command[0]), cmd, None, None, True,
                                    sp.DETACHED_PROCESS | 0x80000, None, str(Path.home()),
                                    c.byref(si), c.byref(info)):
                raise c.WinError(c.get_last_error())
        finally:
            k.DeleteProcThreadAttributeList(attrs)
        try:
            _winapi.CloseHandle(info.thread)
            if _winapi.WaitForSingleObject(info.process, int(timeout * 1000)) != 0:
                raise TimeoutError()
            out.seek(0)
            err.seek(0)
            return _winapi.GetExitCodeProcess(info.process), out.read(4096), err.read(4096)
        except OSError as exc:
            # After creation every failure is ambiguous. The run lock and job
            # still cover a surviving child. Do not signal or retry it.
            raise TimeoutError() from exc
        finally:
            _winapi.CloseHandle(info.process)


def queue(lock, request):
    try:
        session, message = json.loads(request)
        if (not isinstance(session, str) or not isinstance(message, str)
                or not re.fullmatch(r"[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}", session)
                or not message.startswith("UTP saved a response for ") or "\0" in message):
            return "not-started"
        exe = Path.home() / ".codex/packages/app-server-daemon/current/bin/codex.exe"
        status, out, err = worker(lock, [exe, "queue", "--thread", session, "--resume", "--message", message])
    except TimeoutError:
        return "uncertain"
    except (OSError, TypeError, ValueError):
        return "not-started"
    pattern = rb"Queued message [A-Za-z0-9._:-]+ for thread " + session.encode() + rb"\."
    if status or not re.match(pattern, out.strip()):
        return "uncertain"
    return "queued-with-warning" if err.strip() else "queued"


def result_code(status, result):
    if status:
        return status
    if (result.get("admission") != "granted" or result.get("code") != 0
            or not isinstance(result.get("enabled"), bool)):
        return 2
    return 0


def poll(lock, node, cli):
    if not (node.is_absolute() and node.name.lower() == "node.exe"
            and cli.is_absolute() and cli.name.lower() == "main.js"):
        raise ValueError("invalid client")
    with launch_client(lock, [node, cli, "pickup", "run", "--json"]) as child:
        with child.stdin, child.stdout:
            child.stdin.write(f"utp-pickup {os.getpid()} {child.pid}\n".encode())
            child.stdin.flush()
            while True:
                line = child.stdout.readline(32769)
                if not line.startswith(b"queue "):
                    result = json.loads(line + child.stdout.read(32769))
                    break
                if not line.endswith(b"\n") or len(line) > 32768:
                    raise ValueError("invalid request")
                answer = queue(lock, line[6:])
                child.stdin.write((answer + "\n").encode())
                child.stdin.flush()
        return result_code(child.wait(), result)


if __name__ == "__main__":
    try:
        sys.exit(poll(receive(), Path(sys.argv[1]), Path(sys.argv[2])))
    except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError):
        sys.exit(2)

"""Bounded Vibe TUI/app-server API stand-ins, never a stock runtime claim.

The TUI consumes the actual package-prepared VIBE_APP_SERVER_CMD. Its original
stdio app-server connection passes through the unchanged managed proxy. Native
events follow Vibe 3.2.2's public history, enqueue, and history-clear contracts.
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import select
import shlex
import signal
import subprocess
import sys
import time


MAX_LINE = 64 * 1024


class Stopped(BaseException):
    pass


class Evidence:
    def __init__(self, configuration, mode):
        self.configuration = configuration
        self.file = (Path(configuration["root"]) / f"{mode}-events.jsonl").open("x", buffering=1)
        self.count = 0

    def record(self, event, **values):
        line = json.dumps({"fixture_id": self.configuration["fixture_id"], "event": event, **values}, ensure_ascii=False)
        self.count += 1
        if self.count > 256 or len(line.encode()) > MAX_LINE:
            raise ValueError("Native fixture evidence exceeded its bound")
        self.file.write(line + "\n")


def identity(pid):
    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return {"pid": pid, "start_ticks": fields[19]}


class Lines:
    def __init__(self, stream):
        self.stream = stream
        self.buffer = b""

    def read(self, timeout):
        if b"\n" not in self.buffer:
            if not select.select([self.stream], [], [], timeout)[0]:
                return None
            chunk = os.read(self.stream.fileno(), 32768)
            if not chunk:
                if self.buffer:
                    raise ValueError("Native fixture received an incomplete frame")
                raise EOFError
            self.buffer += chunk
        if len(self.buffer) > MAX_LINE:
            raise ValueError("Native fixture frame exceeded its bound")
        if b"\n" not in self.buffer:
            return None
        line, self.buffer = self.buffer.split(b"\n", 1)
        return line.decode("utf-8")


def write(stream, frame):
    line = json.dumps({"jsonrpc": "2.0", **frame}, ensure_ascii=False).encode() + b"\n"
    if len(line) > MAX_LINE:
        raise ValueError("Native fixture output exceeded its bound")
    stream.write(line)
    stream.flush()


def tui(configuration, evidence):
    expected = configuration["expected"]
    command = shlex.split(os.environ["VIBE_APP_SERVER_CMD"])
    if len(command) != 2 or Path(command[0]).resolve() != Path(configuration["node"]):
        raise ValueError("Original TUI did not receive the actual package-prepared proxy")
    asset = Path(command[1]).resolve(strict=True)
    if asset.name != "vibe-chat.mjs":
        raise ValueError("Original TUI did not receive the managed proxy entry")
    for name, expected_digest in configuration["asset_files"].items():
        if hashlib.sha256((asset.parent / name).read_bytes()).hexdigest() != expected_digest:
            raise ValueError("Prepared managed proxy bytes differ from installed package")
    registration = Path(os.environ["VNM_VIBE_CHAT_DIRECTORY"]) / "native-chat.json"
    evidence.record("tui_start", **identity(os.getpid()), registration_file=str(registration),
        command=command, asset=str(asset), asset_sha256=hashlib.sha256(asset.read_bytes()).hexdigest())
    child = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
    evidence.record("proxy_start", **identity(child.pid))
    lines = Lines(child.stdout)
    sequence = 0
    responses = 0

    def receive(timeout):
        nonlocal responses
        line = lines.read(timeout)
        if line is None:
            return None
        frame = json.loads(line)
        responses += 1
        if responses > 128 or frame.get("jsonrpc") != "2.0":
            raise ValueError("Original TUI received invalid native frames")
        if "id" in frame and (type(frame["id"]) is not int or not 0 <= frame["id"] < 2**64):
            raise ValueError("Rust TUI native response identity must be u64")
        return frame

    def call(method, params):
        nonlocal sequence
        sequence += 1
        write(child.stdin, {"id": sequence, "method": method, "params": params})
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            frame = receive(.1)
            if frame is not None and "id" in frame:
                if frame.get("id") != sequence or "method" in frame or "error" in frame:
                    raise ValueError("Original TUI lost native request correlation")
                return frame["result"]
        raise TimeoutError("Original TUI native request timed out")

    try:
        call("initialize", {"clientInfo": {"name": "vibe-native-api-fixture", "version": "1"}, "capabilities": {}})
        write(child.stdin, {"method": "initialized", "params": {}})
        result = call("session/start", {"agentConfig": {"cwd": str(Path(configuration["root"]) / "workspace")}})
        session_id = result["state"]["session"]["id"]
        print("Vibe native API fixture terminal ready; not an installed Vibe runtime.", flush=True)
        terminal = Lines(sys.stdin.buffer)
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            # Native notifications continue to drain while the terminal awaits input.
            frame = receive(0)
            if frame is not None and "id" in frame:
                raise ValueError("Original TUI received an unsolicited response")
            line = terminal.read(.05)
            if line is None:
                continue
            line = line.rstrip("\r")
            evidence.record("terminal_line", session_id=session_id, text=line)
            if line == expected["terminal_input"]:
                prepared = call("workspace/prompt/prepare", {"sessionId": session_id, "message": line, "titleContent": None})
                entry_id = f"terminal-{configuration['fixture_id']}"
                call("session/turn/enqueue", {"sessionId": session_id, "idempotencyKey": entry_id,
                    "entries": [{"role": "user", "entryId": entry_id,
                        "content": [{"type": "text", "text": prepared["prompt"]["promptText"]}], "annotations": {}}]})
            elif line == expected["switch_input"]:
                # Stock /clear adopts the server's new ID without replacing the TUI or server.
                result = call("session/history/clear", {"sessionId": session_id})
                session_id = result["state"]["session"]["id"]
                evidence.record("adopted_replacement", session_id=session_id)
                print("Native fixture adopted its replacement conversation.", flush=True)
            else:
                raise ValueError("Unexpected native terminal fixture input")
        raise TimeoutError("Native fixture exceeded its scenario lifetime")
    except (Stopped, EOFError):
        pass
    finally:
        # Ordinary original-client EOF closes this one owned server transport.
        for number in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
            signal.signal(number, signal.SIG_IGN)
        child.stdin.close()
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            evidence.record("failure", reason="Managed proxy did not exit after original TUI EOF")
            child.terminate()
            try:
                child.wait(timeout=2)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=2)
        evidence.record("tui_exit", proxy_exit_code=child.returncode)


def server(configuration, evidence):
    if (os.environ.get("VIBE_APP_SERVER_CMD") != configuration["native_command"] or
            any(name in os.environ for name in ("VNM_VIBE_CHAT_DIRECTORY", "VNM_VIBE_CHAT_NATIVE_ARGV", "VNM_VIBE_CHAT_ORIGINAL_COMMAND"))):
        raise ValueError("Managed proxy did not preserve the original server environment boundary")
    evidence.record("server_start", **identity(os.getpid()), command=sys.argv[2:])
    expected = configuration["expected"]
    generation = 0
    event_id = 0
    history = []
    session = None
    scheduled = []
    initialized = False
    ready = False
    request_count = 0
    log_summary = {"enabled": False, "persisted": False}

    def state():
        return {"format": "vibe.public-session-state/v1", "eventId": event_id,
            "session": session, "history": history, "turns": [], "activeCallbacks": []}

    def activation():
        nonlocal generation, session, history
        generation += 1
        history = []
        session = {"id": f"vibe-native-fixture-{configuration['fixture_id']}-{generation}",
            "title": "Vibe native API fixture", "status": {"type": "idle"},
            "cwd": str(Path(configuration["root"]) / "workspace"), "createdAt": 1, "updatedAt": 1}
        evidence.record("activation", session_id=session["id"])

    def notify(method, **params):
        nonlocal event_id
        event_id += 1
        write(sys.stdout.buffer, {"method": method, "params": {"sessionId": session["id"],
            "eventId": event_id, "emittedAt": 1, **params}})

    def entry(identifier, role, text, status="completed"):
        value = {"id": identifier, "sessionId": session["id"], "turnId": "fixture-turn",
            "createdAt": 1, "updatedAt": 1, "generationStatus": status, "type": "message",
            "role": role, "content": [{"type": "text", "text": text}]}
        history.append(value)
        notify("history/entryAdded", entry=value)
        return value

    def append_assistant(value, text, completed):
        value["content"][0]["text"] += text
        patch = [{"op": "append", "path": "/content/0/text", "value": text}]
        if completed:
            value["generationStatus"] = "completed"
            patch.append({"op": "replace", "path": "/generationStatus", "value": "completed"})
        notify("history/entryUpdated", entryId=value["id"], patch=patch)
        if completed:
            evidence.record("assistant_completed", session_id=session["id"], entry_id=value["id"],
                sha256=hashlib.sha256(value["content"][0]["text"].encode()).hexdigest())

    lines = Lines(sys.stdin.buffer)
    deadline = time.monotonic() + 180
    try:
        while time.monotonic() < deadline:
            while scheduled and scheduled[0][0] <= time.monotonic():
                _, value, text, completed = scheduled.pop(0)
                append_assistant(value, text, completed)
            line = lines.read(.05)
            if line is None:
                continue
            frame = json.loads(line)
            request_count += 1
            if request_count > 64 or frame.get("jsonrpc") != "2.0":
                raise ValueError("Native fixture received invalid requests")
            method = frame["method"]
            params = frame.get("params", {})
            if method == "initialized":
                if not initialized or "id" in frame:
                    raise ValueError("Native initialized notification was invalid")
                ready = True
                continue
            evidence.record("native_request", method=method, params=params)
            after_response = None
            if method == "initialize" and not initialized:
                initialized = True
                result = {"serverInfo": {"name": "vibe-native-api-fixture", "version": "1"},
                    "protocolVersion": 1, "processId": os.getpid(), "platformCredentials": False}
            elif not ready:
                raise ValueError("Native fixture request preceded initialization")
            elif method == "session/start" and session is None:
                if params != {"agentConfig": {"cwd": str(Path(configuration["root"]) / "workspace")}}:
                    raise ValueError("Original session start context changed")
                activation()
                result = {"state": state(), "lastEventId": event_id}
            else:
                if session is None or params.get("sessionId") != session["id"]:
                    raise ValueError("Native request targeted an unowned conversation")
                if method == "session/read":
                    if params != {"sessionId": session["id"], "history": {"limit": 200, "direction": "backward"},
                            "turns": {"limit": 1, "direction": "backward"}}:
                        raise ValueError("Native snapshot request changed its bounded shape")
                    result = {"state": state(), "lastEventId": event_id}
                elif method == "workspace/prompt/prepare":
                    if params["message"] != expected["terminal_input"]:
                        raise ValueError("Unexpected terminal prompt preparation")
                    result = {"prompt": {"displayText": params["message"], "promptText": params["message"], "images": []}}
                elif method == "session/turn/enqueue":
                    entries = params["entries"]
                    if len(entries) != 1 or entries[0]["role"] != "user" or not params.get("idempotencyKey"):
                        raise ValueError("Native enqueue did not carry one identified human entry")
                    human = entries[0]
                    content = human["content"]
                    if len(content) != 1 or content[0]["type"] != "text" or not human.get("entryId"):
                        raise ValueError("Unexpected native human content")
                    text = content[0]["text"]
                    kind = "rich_input" if text == expected["prompt"] else "terminal_input"
                    if kind == "terminal_input" and text != expected["terminal_input"]:
                        raise ValueError("Unexpected native human text")
                    evidence.record(kind, session_id=params["sessionId"], text=text, entry_id=human["entryId"],
                        idempotency_key=params["idempotencyKey"])
                    result = {"queueItemId": human["entryId"]}
                    after_response = (kind, human["entryId"], text)
                elif method == "session/history/clear" and generation == 1 and not scheduled:
                    previous = session["id"]
                    activation()
                    evidence.record("navigation", **{"from": previous, "to": session["id"]})
                    result = {"state": state(), "sessionLog": log_summary}
                    after_response = ("clear", previous)
                else:
                    raise ValueError(f"Unexpected native fixture method: {method}")
            write(sys.stdout.buffer, {"id": frame["id"], "result": result})
            if after_response:
                if after_response[0] == "clear":
                    notify("session/contextCleared", oldSessionId=after_response[1], state=state(), sessionLog=log_summary)
                else:
                    kind, identifier, text = after_response
                    entry(identifier, "user", text)
                    if kind == "rich_input":
                        body = expected["assistant_text"]
                        value = entry("fixture-assistant", "assistant", body[:128], "in_progress")
                        middle = len(body) // 2
                        now = time.monotonic()
                        scheduled.extend([(now + .5, value, body[128:middle], False),
                            (now + 1, value, body[middle:], True)])
        raise TimeoutError("Native app-server fixture exceeded its scenario lifetime")
    except (Stopped, EOFError):
        pass
    finally:
        evidence.record("server_exit", pending_updates=len(scheduled))


def main():
    mode = sys.argv[1]
    if "--version" in sys.argv[2:]:
        print("vibe 3.2.2\nNative API fixture for actual-host validation; not an installed Vibe runtime.")
        return 0
    if "--help" in sys.argv[2:]:
        print("Vibe native API fixture\n  --trust\n  --cli-plugins")
        return 0
    configuration = json.loads((Path(__file__).resolve().parent / "configuration.json").read_text())
    evidence = Evidence(configuration, mode)

    def stop(_number, _frame):
        raise Stopped

    for number in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
        signal.signal(number, stop)
    try:
        if mode == "tui":
            tui(configuration, evidence)
        elif mode == "server":
            server(configuration, evidence)
        else:
            raise ValueError("Unknown native fixture role")
        return 0
    except Exception as error:
        evidence.record("failure", reason=str(error))
        raise
    finally:
        evidence.file.close()


if __name__ == "__main__":
    raise SystemExit(main())

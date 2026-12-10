"""Vibe native API fixture peer for the separate actual Logonomic host gate.

The original-terminal and app-server peers below simulate native APIs. The
installed provider adapter and its prepared managed proxy execute unchanged.
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import signal
import socket
import sys
import time


support = Path(sys.argv[sys.argv.index("--support-directory") + 1]).resolve(strict=True)
sys.path.insert(0, str(support))
from provider_chat_peer import assistant_text, parse_arguments, read_records, run_peer


def selected_node():
    executable = os.environ.get("LOGONOMIC_PROVIDER_CHAT_NODE_EXECUTABLE")
    if executable is not None and not Path(executable).is_absolute():
        raise ValueError("Explicit provider fixture Node executable must be an absolute path")
    if executable is None:
        executable = shutil.which("node")
    if executable is None:
        raise RuntimeError("Vibe native API fixture requires existing Node")
    node = Path(executable).resolve(strict=True)
    with node.open("rb") as stream:
        header = stream.read(4)
    if node.name != "node" or not os.access(node, os.X_OK) or header != b"\x7fELF":
        raise ValueError("Vibe Linux host fixture requires an existing native Node executable")
    return node


def process_alive(record):
    """Match the owned process's Linux start time as well as its PID."""
    try:
        fields = Path(f"/proc/{record['pid']}/stat").read_text().rsplit(")", 1)[1].split()
        return fields[0] != "Z" and fields[19] == record["start_ticks"]
    except (FileNotFoundError, ProcessLookupError):
        return False


def main():
    options = parse_arguments("vibe")
    root = options.directory
    manifest = json.loads((options.package_directory / "logonomic-cli-addon.json").read_text())
    if manifest["package_id"] != "logonomic.cli.vibe":
        raise ValueError("Vibe peer requires the real Vibe provider package")
    for name in ("bin", "profile", "workspace"):
        (root / name).mkdir(mode=0o700)
    node = selected_node()
    runtime = root / "vibe_chat_host_runtime.py"
    shutil.copy2(Path(__file__).resolve().parent / "support" / runtime.name, runtime)
    for name, mode in (("vibe-rs", "tui"), ("vibe-app-server", "server")):
        launcher = root / "bin" / name
        launcher.write_text(f"#!{sys.executable}\nimport runpy, sys\n"
            f"sys.argv = [{str(runtime)!r}, {mode!r}, *sys.argv[1:]]\n"
            f"runpy.run_path({str(runtime)!r}, run_name='__main__')\n")
        launcher.chmod(0o700)
    expected = {"prompt": f"LOGONOMIC_PROVIDER_CHAT_INPUT_{options.fixture_id}",
        "assistant_text": assistant_text(options.fixture_id),
        "terminal_input": f"LOGONOMIC_PROVIDER_CHAT_TERMINAL_{options.fixture_id}",
        "switch_input": "/clear", "selection_after_switch": "retire", "discovery_after_switch": "replacement"}
    asset = (options.package_directory / "assets/vibe-chat.mjs").resolve(strict=True)
    asset_files = {name: hashlib.sha256((asset.parent / name).read_bytes()).hexdigest()
        for name in ("vibe-chat.mjs", "session_chat_native_endpoint.mjs")}
    native_command = shlex.join([str(root / "bin/vibe-app-server"), "--cli-plugins"])
    configuration = {"fixture_id": options.fixture_id, "root": str(root),
        "asset": str(asset), "asset_files": asset_files, "node": str(node),
        "native_command": native_command, "expected": expected}
    (root / "configuration.json").write_text(json.dumps(configuration, ensure_ascii=False) + "\n")
    first_id = f"vibe-native-fixture-{options.fixture_id}-1"
    second_id = f"vibe-native-fixture-{options.fixture_id}-2"
    evidence_paths = [root / "tui-events.jsonl", root / "server-events.jsonl"]

    def records():
        values = [record for path in evidence_paths for record in read_records(path)]
        if any(item.get("fixture_id") != options.fixture_id for item in values):
            raise AssertionError("Native fixture evidence identity changed")
        if any(item["event"] == "failure" for item in values):
            raise AssertionError("Native fixture recorded a failure")
        return values

    def processes(values):
        return [item for item in values if item["event"] in ("tui_start", "proxy_start", "server_start")]

    def assert_scenario(request):
        values = records()
        rich = [item for item in values if item["event"] == "rich_input"]
        terminal = [item for item in values if item["event"] == "terminal_input"]
        typed = [item for item in values if item["event"] == "terminal_line"]
        navigation = [item for item in values if item["event"] == "navigation"]
        completed = [item for item in values if item["event"] == "assistant_completed"]
        activations = [item for item in values if item["event"] == "activation"]
        starts = processes(values)
        original = next(item for item in starts if item["event"] == "tui_start")
        assert original["asset_sha256"] == asset_files["vibe-chat.mjs"], original
        assert len(rich) == 1 and rich[0]["session_id"] == first_id and rich[0]["text"] == expected["prompt"], rich
        assert len(terminal) == 1 and terminal[0]["session_id"] == first_id and terminal[0]["text"] == expected["terminal_input"], terminal
        assert [item["text"] for item in typed] == [expected["terminal_input"], expected["switch_input"]], typed
        assert len(navigation) == 1 and navigation[0]["from"] == first_id and navigation[0]["to"] == second_id, navigation
        assert [item["session_id"] for item in activations] == [first_id, second_id], activations
        assert len(completed) == 1 and completed[0]["sha256"] == hashlib.sha256(expected["assistant_text"].encode()).hexdigest(), completed
        assert sorted(item["event"] for item in starts) == ["proxy_start", "server_start", "tui_start"], starts
        assert request.get("selected_conversation", first_id) == first_id, request
        assert any(item["event"] == "adopted_replacement" and item["session_id"] == second_id for item in values), values
        if request["operation"] == "assert":
            assert all(process_alive(item) for item in starts), "Original TUI/proxy/server did not survive native navigation"
        return {"proof_kind": "native-api-fixture", "rich_input_count": len(rich),
            "terminal_input_count": len(terminal), "navigation_count": len(navigation),
            "original_conversation": first_id, "destination_conversation": second_id,
            "destination_rich_inputs": 0, "event_count": len(values),
            "loaded_asset": original["asset"], "installed_asset": str(asset), "asset_sha256": original["asset_sha256"],
            "native_processes": [{key: item[key] for key in ("event", "pid", "start_ticks")} for item in starts]}

    def finish(request):
        evidence = assert_scenario(request)
        values = records()
        assert any(item["event"] == "tui_exit" for item in values), "Original PTY fixture did not shut down"
        assert any(item["event"] == "server_exit" for item in values), "Original app-server fixture did not shut down"
        assert not any(process_alive(item) for item in processes(values)), "Native fixture or managed proxy remains alive"
        registration = next(item["registration_file"] for item in values if item["event"] == "tui_start")
        retained = Path(registration).exists()
        if retained:
            descriptor = json.loads(Path(registration).read_text())
            try:
                with socket.create_connection(("127.0.0.1", descriptor["port"]), timeout=.2):
                    raise AssertionError("Native endpoint still accepts connections after shutdown")
            except ConnectionRefusedError:
                pass
        return {**evidence, "native_cleanup_confirmed": True, "registration_retained_after_exit": retained}

    def cleanup():
        values = [record for path in evidence_paths if path.exists() for record in read_records(path)]
        owned = processes(values)
        for item in owned:
            if process_alive(item):
                try:
                    os.kill(item["pid"], signal.SIGTERM)
                except ProcessLookupError:
                    pass
        until = time.monotonic() + 2
        while any(process_alive(item) for item in owned) and time.monotonic() < until:
            time.sleep(.05)
        for item in owned:
            if process_alive(item):
                try:
                    os.kill(item["pid"], signal.SIGKILL)
                except ProcessLookupError:
                    pass

    ready = {"launcher": {"script_body": shlex.quote(str(root / "bin/vibe-rs")) + " --trust",
        "runner_key": "direct", "environment": {
            "PATH": os.pathsep.join([str(root / "bin"), str(node.parent), "/usr/bin", "/bin"]),
            "VIBE_HOME": str(root / "profile"), "VIBE_APP_SERVER_CMD": native_command}},
        "working_directory": str(root / "workspace"), "expected": expected}
    return run_peer("vibe", options, ready, assert_scenario, finish, cleanup)


if __name__ == "__main__":
    raise SystemExit(main())

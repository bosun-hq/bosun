"""Verify Keychain sharing in two signed simulator apps, plus an unentitled app."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import uuid
from xcode_fixture import project

CRATE = Path(__file__).resolve().parents[1]
TEAM = "BOSUNTEST1"
GROUP = f"{TEAM}.dev.bosun.simulator-shared"
PRIVATE_GROUP = f"{TEAM}.dev.bosun.simulator-private"
DEVICE_TYPE = "com.apple.CoreSimulator.SimDeviceType.iPhone-17"


def command(*argv, env=None, timeout=60):
    return subprocess.run(
        argv, check=True, text=True, stdout=subprocess.PIPE, env=env, timeout=timeout,
    ).stdout


def simctl(*args, timeout=60):
    return command("xcrun", "simctl", *args, timeout=timeout)


def build(directory):
    # Build once with the same Keychain query in all three app bundles.
    env = os.environ | {
        "BOSUN_RELEASE_STORAGE": "0",
        "BOSUN_KEYCHAIN_ACCESS_GROUP": GROUP,
        "BOSUN_KEYCHAIN_PRIVATE_ACCESS_GROUP": PRIVATE_GROUP,
        "IPHONEOS_DEPLOYMENT_TARGET": "26.0",
        "CARGO_TARGET_DIR": os.environ.get("CARGO_TARGET_DIR", str(directory / "target")),
    }
    output = command(
        "cargo", "build", "--locked", "--manifest-path", str(CRATE / "Cargo.toml"),
        "--target", "aarch64-apple-ios-sim", "--example", "ios_keychain_smoke",
        "--message-format=json-render-diagnostics", env=env, timeout=300,
    )
    for line in output.splitlines():
        message = json.loads(line)
        if message.get("target", {}).get("name") == "ios_keychain_smoke":
            library = next((Path(file) for file in message.get("filenames", []) if file.endswith(".a")), None)
            if library is not None:
                return library
    raise RuntimeError("Cargo did not report the simulator static library")


def install(directory, device, binary, role):
    build_dir = directory / role
    package, bundle_id = project(build_dir, Path(__file__).with_name("SimulatorApp.swift"), binary, GROUP, PRIVATE_GROUP, role)
    command("xcodebuild", "-project", str(package), "-target", "Fixture", "-configuration", "Debug",
            "-sdk", "iphonesimulator", "-arch", "arm64", f"CONFIGURATION_BUILD_DIR={build_dir}/out",
            "-quiet", "build", timeout=120)
    app = build_dir / "out" / "Fixture.app"
    simctl("install", device, str(app))
    return bundle_id


def main():
    runtimes = json.loads(simctl("list", "runtimes", "--json"))["runtimes"]
    available = [
        runtime for runtime in runtimes
        if runtime["isAvailable"] and ".iOS-" in runtime["identifier"]
        and int(runtime["version"].split(".")[0]) >= 26
    ]
    if not available:
        raise RuntimeError("An installed iOS Simulator runtime version 26 or newer is required")
    runtime = max(available, key=lambda item: tuple(map(int, item["version"].split("."))))
    with tempfile.TemporaryDirectory(prefix="bosun-ios-keychain-") as temporary:
        directory = Path(temporary)
        binary = build(directory)
        device = simctl("create", "Bosun Keychain Fixture", DEVICE_TYPE, runtime["identifier"]).strip()
        try:
            simctl("boot", device)
            simctl("bootstatus", device, "-b", timeout=180)
            writer = install(directory, device, binary, "writer")
            reader = install(directory, device, binary, "reader")
            outsider = install(directory, device, binary, "outsider")
            key = f"bosun-simulator-test-{uuid.uuid4().hex}"
            for app, operation in (
                (writer, "write"), (outsider, "deny"), (reader, "read-delete"), (writer, "absent"),
            ):
                evidence = simctl("launch", "--console", device, app, operation, key, timeout=30)
                marker = f"bosun-keychain-smoke:{operation}:ok"
                if marker not in evidence:
                    raise RuntimeError(f"Simulator did not complete {operation}: {evidence}")
                print(marker, flush=True)
        finally:
            for action in ("shutdown", "delete"):
                subprocess.run(["xcrun", "simctl", action, device], check=False, timeout=60)


if __name__ == "__main__":
    main()

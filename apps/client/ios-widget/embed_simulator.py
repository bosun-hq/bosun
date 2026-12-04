"""Embed a built Activity widget in a copy of an already compiled iOS Simulator app."""

import argparse
from pathlib import Path
import plistlib
import shutil
import subprocess
import tempfile


def plist(path):
    with path.open("rb") as source:
        return plistlib.load(source)


def command(*args):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE).stdout


def embed(host, widget, entitlements, output):
    app = plist(host / "Info.plist")
    extension = plist(widget / "Info.plist")
    if app.get("CFBundleSupportedPlatforms") != ["iPhoneSimulator"] or (
        extension.get("CFBundleSupportedPlatforms") != ["iPhoneSimulator"]
    ):
        raise ValueError("Both inputs must be iOS Simulator bundles")
    if extension["CFBundleIdentifier"] != app["CFBundleIdentifier"] + ".activity":
        raise ValueError("Widget bundle identifier must match the application")
    for key in ("CFBundleVersion", "CFBundleShortVersionString"):
        if app[key] != extension[key]:
            raise ValueError(f"Widget and application {key} must match")
    group = extension.get("BosunActivityKeychainGroup")
    if not group or "$(" in group:
        raise ValueError("Widget must be built with an explicit Keychain group")

    command("codesign", "--verify", "--strict", str(widget))
    if group not in entitlements.get("keychain-access-groups", []):
        raise ValueError("Build the host with the same simulated Keychain access group before embedding the widget")
    app["NSSupportsLiveActivities"] = True
    app["BosunActivityKeychainGroup"] = group

    # Copy and sign in a temporary directory. Publish only after the nested signature verifies.
    with tempfile.TemporaryDirectory(dir=output.parent, prefix=".bosun-activity-") as temp:
        stage = Path(temp) / output.name
        shutil.copytree(host, stage, symlinks=True)
        plugins = stage / "PlugIns"
        plugins.mkdir(exist_ok=True)
        shutil.copytree(widget, plugins / widget.name, symlinks=True)
        (stage / "Info.plist").write_bytes(plistlib.dumps(app, fmt=plistlib.FMT_BINARY))

        # Simulator entitlements may already be embedded in the executable by the linker.
        command("codesign", "--force", "--sign", "-", "--preserve-metadata=entitlements", str(stage))
        command("codesign", "--verify", "--deep", "--strict", str(stage))
        stage.rename(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", type=Path)
    parser.add_argument("widget", type=Path)
    parser.add_argument("host_entitlements", type=Path, help="simulated entitlements used when building the host")
    parser.add_argument("output", type=Path, help="a new .app path")
    args = parser.parse_args()
    if args.output.exists() or args.output.is_symlink() or args.output.suffix != ".app":
        parser.error("output must be a new .app path")
    embed(args.host, args.widget, plist(args.host_entitlements), args.output)


if __name__ == "__main__":
    main()

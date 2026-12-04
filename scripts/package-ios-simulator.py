"""Build Bosun's NSH Rust app with simulator Keychain access groups."""

import argparse
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess

from ios_staging_package import client_entry, restrict_staging_capabilities

APP = Path(__file__).resolve().parents[1] / "apps" / "client"
PREFIX = "BOSUNTEST1"
SHARED_GROUP = f"{PREFIX}.dev.bosun.notifications"


def verify_keychain(host, entitlements, groups):
    info = plistlib.loads((host / "Info.plist").read_bytes())
    binary = (host / info["CFBundleExecutable"]).read_bytes()
    # NSH can build a runner with unset option_env! values. Strings from the
    # linked plist alone would pass a check for the compiled access groups.
    before, linked, after = binary.partition(entitlements.read_bytes())
    if not linked or any(group.encode() not in before and group.encode() not in after for group in groups):
        raise ValueError("Simulator runner is missing its linked or compiled Keychain access groups")


def package(app, out, bundle_id, live_activity=False, staging=False):
    if not re.fullmatch(r"[A-Za-z0-9.-]+", bundle_id):
        raise ValueError("Invalid simulator bundle identifier")
    private_group = f"{PREFIX}.{bundle_id}"
    if private_group == SHARED_GROUP:
        raise ValueError("The app must have a private Keychain access group")
    # Xcode links simulator entitlements into Mach-O. Adding restricted entitlements
    # to an ad hoc code signature instead can prevent the simulator from launching.
    out.mkdir(parents=True, exist_ok=True)
    entitlements = out / "simulator.entitlements"
    groups = [private_group, SHARED_GROUP]
    entitlements.write_bytes(plistlib.dumps({"keychain-access-groups": groups}))
    env = os.environ.copy()
    flags = env.get("CARGO_ENCODED_RUSTFLAGS")
    if flags is None:
        flags = "\x1f".join(env.get("RUSTFLAGS", "").split())
    flags = "\x1f".join(filter(None, [
        flags, "-C", f"link-arg=-Wl,-sectcreate,__TEXT,__entitlements,{entitlements}",
    ]))
    env.update(
        BOSUN_RELEASE_STORAGE="0",
        BOSUN_KEYCHAIN_ACCESS_GROUP=SHARED_GROUP,
        BOSUN_KEYCHAIN_PRIVATE_ACCESS_GROUP=private_group,
        CARGO_ENCODED_RUSTFLAGS=flags,
        CARGO_TARGET_DIR=env.get("CARGO_TARGET_DIR", str(app / "target" / "ios-simulator")),
        IPHONEOS_DEPLOYMENT_TARGET="17.2",
    )
    with client_entry(app, staging) as entry:
        subprocess.run([
            "nsh", "package", "--target", "ios-simulator", "--id", bundle_id, "--out", str(out), str(entry),
        ], env=env, check=True)
    config = json.loads((app / "nsh.json").read_text())
    host = out / f'{config["name"]}.app'
    verify_keychain(host, entitlements, groups)
    if staging:
        restrict_staging_capabilities(host, bundle_id)
        subprocess.run(["codesign", "--force", "--sign", "-", host], check=True)
        subprocess.run(["codesign", "--verify", "--strict", host], check=True)
    if live_activity:
        add_live_activity(app, out, bundle_id, entitlements)


def add_live_activity(app, out, bundle_id, entitlements):
    config = json.loads((app / "nsh.json").read_text())
    host = out / f'{config["name"]}.app'
    project = out / "activity-project"
    shutil.copytree(APP / "ios-widget", project, dirs_exist_ok=True)
    subprocess.run(["xcodegen", "generate", "--spec", str(project / "project.yml")], check=True)
    products = out / "activity-products"
    subprocess.run([
        "xcodebuild", "-project", str(project / "BosunLiveActivity.xcodeproj"),
        "-target", "BosunActivityWidget", "-configuration", "Release", "-sdk", "iphonesimulator",
        f"CONFIGURATION_BUILD_DIR={products}", f"OBJROOT={out / 'activity-objects'}",
        f"BOSUN_APP_ID={bundle_id}", f"BOSUN_ACTIVITY_GROUP={SHARED_GROUP}",
        f'MARKETING_VERSION={config["version"]}', f'CURRENT_PROJECT_VERSION={config["build"]}',
    ], check=True)
    destination = out / "with-activity"
    destination.mkdir(exist_ok=True)
    subprocess.run([
        "python3", str(project / "embed_simulator.py"), str(host),
        str(products / "BosunActivityWidget.appex"), str(entitlements), str(destination / host.name),
    ], check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--app", type=Path, default=APP, help="NSH app directory")
    parser.add_argument("--id", help="Override the simulator bundle identifier")
    parser.add_argument("--live-activity", action="store_true", help="Build and embed the WidgetKit extension")
    parser.add_argument("--staging", action="store_true", help="Build with the fixed staging account and live relay URLs")
    args = parser.parse_args()
    app = args.app.resolve()
    bundle_id = args.id or json.loads((app / "nsh.json").read_text())["id"]
    package(app, args.out.resolve(), bundle_id, args.live_activity, args.staging)

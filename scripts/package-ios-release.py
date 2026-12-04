"""Build and sign the Bosun device app and its embedded WidgetKit extension."""

import argparse
import base64
from contextlib import ExitStack, contextmanager
from datetime import datetime, timezone
from fnmatch import fnmatchcase
from hashlib import sha1
import os
from pathlib import Path
import plistlib
import pwd
import re
import shutil
import subprocess
import tempfile
from typing import NamedTuple

from ios_staging_package import client_entry, restrict_staging_capabilities

ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ID = "dev.bosun.client"
WIDGET_ID = f"{BUNDLE_ID}.activity"
RELAY_PACKAGER = Path(__file__).with_name("package-client-relay.ts").resolve()


def run(*argv):
    subprocess.run(argv, check=True)


def read(*argv):
    return subprocess.check_output(argv)


class SigningProfile(NamedTuple):
    team: str
    prefix: str
    entitlements: dict
    fingerprints: set[str]
    uuid: str
    expires: datetime


def read_profile(path, bundle_id):
    profile = plistlib.loads(read("security", "cms", "-D", "-i", path))
    team, = profile["TeamIdentifier"]
    prefix, = profile["ApplicationIdentifierPrefix"]
    entitlements = profile["Entitlements"]
    if (entitlements.get("application-identifier") != f"{prefix}.{bundle_id}"
            or entitlements.get("com.apple.developer.team-identifier") != team):
        raise ValueError(f"Profile does not match the bundle ID and signing team for {bundle_id}")
    if (
        "iOS" not in profile.get("Platform", [])
        or entitlements.get("get-task-allow") is not False
        or entitlements.get("beta-reports-active") is not True
        or "ProvisionedDevices" in profile
        or profile.get("ProvisionsAllDevices")
    ):
        raise ValueError(f"Expected an iOS App Store distribution profile for {bundle_id}")
    expires = profile["ExpirationDate"].replace(tzinfo=timezone.utc)
    if expires <= datetime.now(timezone.utc):
        raise ValueError(f"App Store profile for {bundle_id} expired on {expires.date()}")
    fingerprints = {sha1(certificate).hexdigest().upper() for certificate in profile["DeveloperCertificates"]}
    uuid = profile["UUID"]
    if not re.fullmatch(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", uuid):
        raise ValueError(f"Invalid App Store profile UUID for {bundle_id}")
    # Use Apple's exact text for the cache filename and Xcode's profile selector.
    return SigningProfile(team, prefix, entitlements, fingerprints, uuid, expires)


def signing_inputs(args, report=False):
    host = read_profile(args.host_profile, BUNDLE_ID)
    widget = read_profile(args.widget_profile, WIDGET_ID)
    if (host.team, host.prefix) != (widget.team, widget.prefix):
        raise ValueError("The host and widget profiles must share a signing team and prefix")
    if host.entitlements.get("aps-environment") != "production":
        raise ValueError(f"The App Store profile for {BUNDLE_ID} must allow production APNs")
    available = read("security", "find-identity", "-v", "-p", "codesigning", args.keychain).decode()
    fingerprints = dict(re.findall(r'^\s*\d+\) ([0-9A-F]{40}) "(Apple Distribution: [^"]+)"', available, re.M))
    for bundle_id, profile in [(BUNDLE_ID, host), (WIDGET_ID, widget)]:
        matches = fingerprints.keys() & profile.fingerprints
        if report:
            print(f"iOS App Store  {bundle_id}  expires {profile.expires.date()}  certificate match: {'yes' if matches else 'no'}", flush=True)
        if not matches:
            raise ValueError(f"No installed Apple Distribution identity matches the profile for {bundle_id}")
    matching = fingerprints.keys() & host.fingerprints & widget.fingerprints
    if len(matching) != 1:
        raise ValueError("Expected one shared Apple Distribution identity for the host and widget")
    identity = matching.pop()
    return host, widget, identity, fingerprints[identity]


def entitlements_for(allowed, groups):
    if any(
        not any(fnmatchcase(group, pattern) for pattern in allowed["keychain-access-groups"])
        for group in groups
    ):
        raise ValueError("The profile does not authorize the required Bosun Keychain groups")
    keys = ("application-identifier", "com.apple.developer.team-identifier",
            "get-task-allow", "beta-reports-active")
    return {key: allowed[key] for key in keys} | {"keychain-access-groups": groups}


def check_app(bundle, bundle_id, version, build):
    info_path = bundle / "Info.plist"
    info = plistlib.loads(info_path.read_bytes())
    required = {
        "CFBundleIdentifier": bundle_id,
        "CFBundleVersion": build,
        "CFBundleShortVersionString": version,
        "CFBundleSupportedPlatforms": ["iPhoneOS"],
    }
    if any(info.get(key) != value for key, value in required.items()):
        raise ValueError(f"Incorrect iOS device bundle metadata for {bundle_id}")
    executable = bundle / info["CFBundleExecutable"]
    if read("xcrun", "lipo", "-archs", executable).strip() != b"arm64":
        raise ValueError(f"Expected a device arm64 executable for {bundle_id}")
    return info_path, info


def signed_entitlements(bundle):
    return plistlib.loads(read("codesign", "--display", "--entitlements", "-", "--xml", bundle))


def sign(bundle, profile, entitlements, identity, keychain, workspace):
    shutil.copyfile(profile, bundle / "embedded.mobileprovision")
    entitlements_path = workspace / f"{bundle.name}.entitlements"
    entitlements_path.write_bytes(plistlib.dumps(entitlements))
    run("codesign", "--force", "--sign", identity, "--keychain", keychain,
        "--generate-entitlement-der", "--entitlements", entitlements_path, bundle)
    run("codesign", "--verify", "--strict", "--verbose=2", bundle)
    if signed_entitlements(bundle) != entitlements:
        raise ValueError(f"Signed entitlements do not match the release policy for {bundle.name}")


def check_storage_namespace(app_binary, widget_binary, staging):
    def service_present(binary, service):
        # The shared access group has a team prefix, unlike the Keychain service.
        return re.search(rb"(?<!\.)" + re.escape(service.encode()), binary) is not None

    def verify(binary, prefix, alternate, suffixes):
        if any(not service_present(binary, prefix + suffix)
               or service_present(binary, alternate + suffix) for suffix in suffixes):
            raise ValueError("The iOS executable was built with the wrong storage namespace")

    development = "dev.bosun.dev"
    production = "dev.bosun"
    prefix, alternate = (development, production) if staging else (production, development)
    verify(app_binary, prefix, alternate, (".device-keys", ".host-only", ".notifications", ".activity"))
    verify(widget_binary, prefix, alternate, (".activity",))
    if (b"dev.bosun.client.dev" in app_binary) != staging:
        raise ValueError("The iOS executable was built with the wrong SQLCipher directory")


def build_bundles(args, work, shared, private):
    client = args.source_root / "apps/client"
    staging = args.channel == "staging"
    build_env = os.environ | {
        # v13's existing iOS development namespace lives in a separate SQLCipher
        # directory and Keychain services. Production retains its existing namespace.
        "BOSUN_RELEASE_STORAGE": "0" if staging else "1",
        "BOSUN_KEYCHAIN_ACCESS_GROUP": shared,
        "BOSUN_KEYCHAIN_PRIVATE_ACCESS_GROUP": private,
        "IPHONEOS_DEPLOYMENT_TARGET": "17.2",
    }
    # Apple's Python shim can inject a macOS SDK into an otherwise clean shell.
    # Let each Cargo target select its own SDK when NSH builds host and device code.
    build_env.pop("SDKROOT", None)
    if build_env.get("NSH_RUNTIME"):
        raise ValueError("Release packaging requires the Bosun native runner")
    payload = work / "Payload"
    package_args = ["package", "--target", "ios", "--id", BUNDLE_ID, "--out", payload,
                    "--icon", "assets/brand/app-icon-ios.png",
                    "--app-version", args.version, "--build", args.build]
    if staging:
        with client_entry(client, staging=True) as entry:
            subprocess.run(["nsh", *package_args, entry], cwd=client, env=build_env, check=True)
    else:
        subprocess.run(["bun", RELAY_PACKAGER, "nsh", client, *package_args],
                       cwd=client, env=build_env, check=True)
    app = payload / "Bosun.app"
    info_path, info = check_app(app, BUNDLE_ID, args.version, args.build)
    binary = (app / info["CFBundleExecutable"]).read_bytes()
    if any(group.encode() not in binary for group in (private, shared)):
        raise ValueError("The device runner is missing its compiled Keychain access groups")
    for name in (b"bosun/native", b"bosun/local-store", b"bosun/live-activity"):
        if name not in binary:
            raise ValueError(f"Bosun native runner is missing {name.decode()}")
    if staging:
        restrict_staging_capabilities(app, BUNDLE_ID)
        # Let the account owner complete the export compliance questionnaire.
        info.pop("ITSAppUsesNonExemptEncryption", None)
        info.pop("ITSEncryptionExportComplianceCode", None)
    modes = info.get("UIBackgroundModes", [])
    info.update({
        "CFBundleDisplayName": "Bosun Staging" if staging else "Bosun Codes",
        "MinimumOSVersion": "17.2",
        "NSSupportsLiveActivities": True,
        "BosunActivityKeychainGroup": shared,
        "UIDeviceFamily": [1],
        "UILaunchScreen": {},
        "UIBackgroundModes": list(dict.fromkeys([*modes, "remote-notification"])),
    })
    info_path.write_bytes(plistlib.dumps(info))

    project = work / "widget"
    shutil.copytree(client / "ios-widget", project)
    run("xcodegen", "generate", "--spec", project / "project.yml")
    products = work / "products"
    run("xcodebuild", "-project", project / "BosunLiveActivity.xcodeproj",
        "-target", "BosunActivityWidget", "-configuration", "Release", "-sdk", "iphoneos",
        f"CONFIGURATION_BUILD_DIR={products}", f"OBJROOT={work / 'objects'}",
        f"SYMROOT={work / 'build'}", "CODE_SIGNING_ALLOWED=NO", "CODE_SIGNING_REQUIRED=NO",
        f"BOSUN_APP_ID={BUNDLE_ID}", f"BOSUN_ACTIVITY_GROUP={shared}",
        f"SWIFT_ACTIVE_COMPILATION_CONDITIONS={'' if staging else 'BOSUN_RELEASE_STORAGE'}",
        f"MARKETING_VERSION={args.version}", f"CURRENT_PROJECT_VERSION={args.build}")
    plugins = app / "PlugIns"
    plugins.mkdir()
    widget = plugins / "BosunActivityWidget.appex"
    shutil.copytree(products / widget.name, widget, symlinks=True)
    _, widget_info = check_app(widget, WIDGET_ID, args.version, args.build)
    if (widget_info["BosunActivityKeychainGroup"] != shared
            or widget_info["NSExtension"]["NSExtensionPointIdentifier"] != "com.apple.widgetkit-extension"):
        raise ValueError("The app must embed the WidgetKit extension with the configured Keychain access group")
    check_storage_namespace(binary, (widget / widget_info["CFBundleExecutable"]).read_bytes(), staging)
    return app, widget


def write_internal_archive(app, work, team, signing_name, identity, host_uuid, widget_uuid):
    archive = work / "Bosun.xcarchive"
    archived_app = archive / "Products/Applications" / app.name
    archived_app.parent.mkdir(parents=True)
    shutil.copytree(app, archived_app, symlinks=True)
    info = plistlib.loads((app / "Info.plist").read_bytes())
    (archive / "Info.plist").write_bytes(plistlib.dumps({
        "ArchiveVersion": 2,
        "CreationDate": datetime.now(timezone.utc).replace(tzinfo=None),
        "Name": "Bosun",
        "SchemeName": "Bosun",
        "ApplicationProperties": {
            "ApplicationPath": f"Applications/{app.name}",
            "Architectures": ["arm64"],
            "CFBundleIdentifier": BUNDLE_ID,
            "CFBundleShortVersionString": info["CFBundleShortVersionString"],
            "CFBundleVersion": info["CFBundleVersion"],
            "SigningIdentity": signing_name,
            "Team": team,
        },
    }))
    options = work / "ExportOptions.plist"
    options.write_bytes(plistlib.dumps({
        "method": "app-store-connect",
        "destination": "export",
        "testFlightInternalTestingOnly": True,
        "manageAppVersionAndBuildNumber": False,
        "uploadSymbols": False,
        "signingStyle": "manual",
        "signingCertificate": identity,
        "teamID": team,
        "provisioningProfiles": {BUNDLE_ID: host_uuid, WIDGET_ID: widget_uuid},
    }))
    return archive, options


def apple_authorization(authorization, work):
    key_id = authorization["ASC_KEY_ID"]
    issuer = authorization["ASC_ISSUER_ID"]
    app_id = authorization["ASC_APP_ID"]
    if not re.fullmatch(r"[A-Za-z0-9]+", key_id) or not re.fullmatch(r"[0-9]+", app_id):
        raise ValueError("Invalid App Store Connect identifiers")
    key = work / f"AuthKey_{key_id}.p8"
    with open(key, "xb", opener=lambda path, flags: os.open(path, flags, 0o600)) as output:
        encoded = "".join(authorization["ASC_PRIVATE_KEY_B64"].split())
        output.write(base64.b64decode(encoded, validate=True))
    return key, key_id, issuer


@contextmanager
def installed_profiles(args, host_uuid, widget_uuid):
    # Foundation can ignore a shell's HOME override when resolving the Xcode cache.
    home = Path(pwd.getpwuid(os.geteuid()).pw_dir)
    env = os.environ | {"HOME": str(home)}
    env.pop("CFFIXED_USER_HOME", None)
    directories = [
        home / "Library/Developer/Xcode/UserData/Provisioning Profiles",
        home / "Library/MobileDevice/Provisioning Profiles",
    ]
    with ExitStack() as cleanup:
        for directory in directories:
            directory.mkdir(parents=True, exist_ok=True)
            for uuid, profile, bundle_id in [
                (host_uuid, args.host_profile, BUNDLE_ID),
                (widget_uuid, args.widget_profile, WIDGET_ID),
            ]:
                installed = directory / f"{uuid}.mobileprovision"
                contents = profile.read_bytes()
                if not installed.exists() and not installed.is_symlink():
                    with open(installed, "xb", opener=lambda path, flags: os.open(path, flags, 0o600)) as destination:
                        cleanup.callback(installed.unlink)
                        destination.write(contents)
                if installed.is_symlink() or not installed.is_file() or installed.read_bytes() != contents:
                    raise ValueError(f"Xcode profile cache contains a different file for {bundle_id}")
        yield env


def export_internal(args, work, archive, options, auth, host_uuid, widget_uuid, output="export"):
    key, key_id, issuer = auth
    with installed_profiles(args, host_uuid, widget_uuid) as env:
        subprocess.run([
            "xcodebuild", "-exportArchive", "-archivePath", archive, "-exportPath", work / output,
            "-exportOptionsPlist", options, "-authenticationKeyPath", key,
            "-authenticationKeyID", key_id, "-authenticationKeyIssuerID", issuer,
        ], check=True, env=env)


def verify_staging_export(args, work, ipa, original):
    extracted = work / "validate-export"
    run("ditto", "-x", "-k", ipa, extracted)
    app, = (extracted / "Payload").glob("*.app")
    widget_path = Path("PlugIns/BosunActivityWidget.appex")
    widget, = (app / "PlugIns").glob("*.appex")
    if widget != app / widget_path:
        raise ValueError("Unexpected TestFlight extension")
    _, info = check_app(app, BUNDLE_ID, args.version, args.build)
    check_app(widget, WIDGET_ID, args.version, args.build)
    if (info["CFBundleDisplayName"] != "Bosun Staging" or "ITSAppUsesNonExemptEncryption" in info
            or "ITSEncryptionExportComplianceCode" in info):
        raise ValueError("Xcode changed the staging display name or encryption questionnaire")
    run("codesign", "--verify", "--deep", "--strict", app)
    for exported, source in [(app, original), (widget, original / widget_path)]:
        expected = signed_entitlements(source)
        actual = signed_entitlements(exported)
        if (actual.get("get-task-allow") is True
                or set(actual["keychain-access-groups"]) != set(expected["keychain-access-groups"])
                or any(actual.get(name) != expected.get(name) for name in (
                    "application-identifier", "com.apple.developer.team-identifier",
                    "aps-environment", "com.apple.security.application-groups",
                ))):
            raise ValueError(f"Xcode changed release entitlements for {exported.name}")


def stage_testflight(args, work, app, team, signing_name, identity, host_uuid, widget_uuid, authorization):
    archive, options = write_internal_archive(app, work, team, signing_name, identity, host_uuid, widget_uuid)
    auth = apple_authorization(authorization, work)
    export_internal(args, work, archive, options, auth, host_uuid, widget_uuid)
    ipa, = (work / "export").glob("*.ipa")
    verify_staging_export(args, work, ipa, app)
    _, key_id, issuer = auth
    # Apple validates the signed IPA without creating a build upload.
    subprocess.run([
        "xcrun", "altool", "--validate-app", "-f", ipa, "--type", "ios",
        "--apiKey", key_id, "--apiIssuer", issuer,
    ], env=os.environ | {"API_PRIVATE_KEYS_DIR": str(work)}, check=True)
    if args.testflight == "upload":
        # Let Xcode set Apple's internal-only delivery marker at upload.
        upload = work / "UploadOptions.plist"
        upload.write_bytes(plistlib.dumps(plistlib.loads(options.read_bytes()) | {"destination": "upload"}))
        # Keep the validated local export available as a workflow artifact.
        export_internal(args, work, archive, upload, auth, host_uuid, widget_uuid, "delivery")
    return ipa


def package(args, work, authorization=None):
    host_profile, widget_profile, identity, signing_name = signing_inputs(args)
    shared = f"{host_profile.prefix}.dev.bosun.notifications"
    private = f"{host_profile.prefix}.{BUNDLE_ID}"
    host_entitlements = entitlements_for(host_profile.entitlements, [private, shared]) | {"aps-environment": "production"}
    widget_entitlements = entitlements_for(widget_profile.entitlements, [shared])
    app, widget = build_bundles(args, work, shared, private)
    sign(widget, args.widget_profile, widget_entitlements, identity, args.keychain, work)
    sign(app, args.host_profile, host_entitlements, identity, args.keychain, work)
    run("codesign", "--verify", "--deep", "--strict", "--verbose=2", app)
    if args.testflight:
        ipa = stage_testflight(args, work, app, host_profile.team, signing_name, identity,
                              host_profile.uuid, widget_profile.uuid, authorization)
    else:
        ipa = work / "Bosun.ipa"
        run("ditto", "-c", "-k", "--keepParent", app.parent, ipa)
    ipa.replace(args.output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-root", type=Path, default=ROOT)
    parser.add_argument("--channel", choices=("production", "staging"), default="production")
    parser.add_argument("--testflight", choices=("validate", "upload"))
    parser.add_argument("--host-profile", type=Path, required=True)
    parser.add_argument("--widget-profile", type=Path, required=True)
    parser.add_argument("--keychain", type=Path, required=True)
    parser.add_argument("--check-signing", action="store_true")
    parser.add_argument("--version")
    parser.add_argument("--build")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.check_signing:
        host, widget, _, _ = signing_inputs(args, report=True)
        with installed_profiles(args, host.uuid, widget.uuid):
            print("Verified both UUID-named profiles in both Xcode caches", flush=True)
        return
    if args.version is None or args.build is None or args.output is None:
        parser.error("packaging requires --version, --build, and --output")
    if not re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", args.version):
        parser.error("expected a numeric X.Y.Z version")
    if not re.fullmatch(r"[1-9][0-9]*", args.build):
        parser.error("expected a positive numeric build number")
    if not os.environ.get("CARGO_TARGET_DIR"):
        parser.error("set CARGO_TARGET_DIR to a task-owned directory")
    if (args.channel == "staging") != bool(args.testflight):
        parser.error("the staging channel requires --testflight validate or --testflight upload")
    if args.channel == "production":
        run("bun", RELAY_PACKAGER, "check")
    args.source_root = args.source_root.resolve()
    args.output = args.output.resolve()
    authorization = None
    if args.testflight:
        authorization = {}
        for name in ("ASC_KEY_ID", "ASC_ISSUER_ID", "ASC_PRIVATE_KEY_B64", "ASC_APP_ID"):
            value = os.environ.pop(name, "")
            if not value:
                parser.error(f"set {name} in bosun-ios-release")
            authorization[name] = value
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="bosun-ios-", dir=args.output.parent) as temp:
        package(args, Path(temp).resolve(), authorization)


if __name__ == "__main__":
    main()

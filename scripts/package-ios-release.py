"""Build and sign the Bosun iOS app for TestFlight."""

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

ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ID = "dev.bosun.client"
ORIGIN_NAME = "BOSUN_PRODUCTION_API_ORIGIN"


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
    profile = read_profile(args.profile, BUNDLE_ID)
    if profile.entitlements.get("aps-environment") != "production":
        raise ValueError(f"The App Store profile for {BUNDLE_ID} must allow production APNs")
    available = read("security", "find-identity", "-v", "-p", "codesigning", args.keychain).decode()
    installed = dict(re.findall(r'^\s*\d+\) ([0-9A-F]{40}) "(Apple Distribution: [^"]+)"', available, re.M))
    matching = installed.keys() & profile.fingerprints
    if report:
        print(f"iOS App Store  {BUNDLE_ID}  expires {profile.expires.date()}  "
              f"certificate match: {'yes' if matching else 'no'}", flush=True)
    if not matching:
        raise ValueError(f"No installed Apple Distribution identity matches the profile for {BUNDLE_ID}")
    if len(matching) != 1:
        raise ValueError(f"Expected one Apple Distribution identity for {BUNDLE_ID}")
    identity = matching.pop()
    return profile, identity, installed[identity]


def entitlements_for(profile):
    """The app's own Keychain group, which every app has, and push. Nothing else the profile would allow."""
    allowed = profile.entitlements
    group = f"{profile.prefix}.{BUNDLE_ID}"
    if not any(fnmatchcase(group, pattern) for pattern in allowed["keychain-access-groups"]):
        raise ValueError("The profile does not authorize the Bosun Keychain group")
    keys = ("application-identifier", "com.apple.developer.team-identifier",
            "get-task-allow", "beta-reports-active")
    return {key: allowed[key] for key in keys} | {
        "keychain-access-groups": [group], "aps-environment": "production",
    }


def check_app(bundle, bundle_id, version, build):
    info_path = bundle / "Info.plist"
    info = plistlib.loads(info_path.read_bytes())
    required = {
        "CFBundleIdentifier": bundle_id,
        "CFBundleVersion": build,
        "CFBundleShortVersionString": version,
        "CFBundleSupportedPlatforms": ["iPhoneOS"],
        # An iPhone app. App Store Connect refuses an iPad app that has only the portrait orientation.
        "UIDeviceFamily": [1],
    }
    if any(info.get(key) != value for key, value in required.items()):
        raise ValueError(f"Incorrect iOS device bundle metadata for {bundle_id}")
    executable = bundle / info["CFBundleExecutable"]
    if read("xcrun", "lipo", "-archs", executable).strip() != b"arm64":
        raise ValueError(f"Expected a device arm64 executable for {bundle_id}")
    privacy = bundle / "PrivacyInfo.xcprivacy"
    if not privacy.is_file() or "NSPrivacyAccessedAPITypes" not in plistlib.loads(privacy.read_bytes()):
        raise ValueError("The iOS app is missing its privacy manifest")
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


def build_app(args, work):
    staging = args.channel == "staging"
    payload = work / "Payload"
    build_env = os.environ.copy()
    # Apple's Python shim can put a macOS SDK into an otherwise clean shell.
    build_env.pop("SDKROOT", None)
    subprocess.run([
        "bun", "scripts/build-ios-app.ts", "device", "--channel", args.channel, "--api-origin", args.api_origin,
        "--version", args.version, "--build", args.build, "--out", payload,
    ], cwd=args.source_root, env=build_env, check=True)
    app = payload / "Bosun.app"
    _, info = check_app(app, BUNDLE_ID, args.version, args.build)
    if info["CFBundleDisplayName"] != ("Bosun Staging" if staging else "Bosun Codes"):
        raise ValueError("The iOS app has the wrong display name")
    if info["BosunKeychainPrefix"] != ("dev.bosun.dev" if staging else "dev.bosun"):
        raise ValueError("The iOS app was built with the wrong storage namespace")
    if not (app / "web/index.html").is_file():
        raise ValueError("The iOS app is missing its page")
    host = args.api_origin.removeprefix("https://").encode()
    if not any(host in script.read_bytes() for script in (app / "web/assets").glob("*.js")):
        raise ValueError("The iOS app's page was built for another service")
    return app


def write_internal_archive(app, work, team, signing_name, identity, uuid):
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
        "provisioningProfiles": {BUNDLE_ID: uuid},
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
def installed_profile(args, uuid):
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
            installed = directory / f"{uuid}.mobileprovision"
            contents = args.profile.read_bytes()
            if not installed.exists() and not installed.is_symlink():
                with open(installed, "xb", opener=lambda path, flags: os.open(path, flags, 0o600)) as destination:
                    cleanup.callback(installed.unlink)
                    destination.write(contents)
            if installed.is_symlink() or not installed.is_file() or installed.read_bytes() != contents:
                raise ValueError(f"Xcode profile cache contains a different file for {BUNDLE_ID}")
        yield env


def export_internal(args, work, archive, options, auth, uuid, output="export"):
    key, key_id, issuer = auth
    with installed_profile(args, uuid) as env:
        subprocess.run([
            "xcodebuild", "-exportArchive", "-archivePath", archive, "-exportPath", work / output,
            "-exportOptionsPlist", options, "-authenticationKeyPath", key,
            "-authenticationKeyID", key_id, "-authenticationKeyIssuerID", issuer,
        ], check=True, env=env)


def verify_staging_export(args, work, ipa, original):
    extracted = work / "validate-export"
    run("ditto", "-x", "-k", ipa, extracted)
    app, = (extracted / "Payload").glob("*.app")
    if (app / "PlugIns").exists():
        raise ValueError("Unexpected TestFlight extension")
    _, info = check_app(app, BUNDLE_ID, args.version, args.build)
    if (info["CFBundleDisplayName"] != "Bosun Staging" or "ITSAppUsesNonExemptEncryption" in info
            or "ITSEncryptionExportComplianceCode" in info):
        raise ValueError("Xcode changed the staging display name or encryption questionnaire")
    run("codesign", "--verify", "--deep", "--strict", app)
    expected = signed_entitlements(original)
    actual = signed_entitlements(app)
    if (actual.get("get-task-allow") is True
            or set(actual["keychain-access-groups"]) != set(expected["keychain-access-groups"])
            or any(actual.get(name) != expected.get(name) for name in (
                "application-identifier", "com.apple.developer.team-identifier",
                "aps-environment", "com.apple.security.application-groups",
            ))):
        raise ValueError("Xcode changed the release entitlements")


def stage_testflight(args, work, app, team, signing_name, identity, uuid, authorization):
    archive, options = write_internal_archive(app, work, team, signing_name, identity, uuid)
    auth = apple_authorization(authorization, work)
    export_internal(args, work, archive, options, auth, uuid)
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
        export_internal(args, work, archive, upload, auth, uuid, "delivery")
    return ipa


def package(args, work, authorization=None):
    profile, identity, signing_name = signing_inputs(args)
    app = build_app(args, work)
    sign(app, args.profile, entitlements_for(profile), identity, args.keychain, work)
    if args.testflight:
        ipa = stage_testflight(args, work, app, profile.team, signing_name, identity, profile.uuid, authorization)
    else:
        ipa = work / "Bosun.ipa"
        run("ditto", "-c", "-k", "--keepParent", app.parent, ipa)
    ipa.replace(args.output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-root", type=Path, default=ROOT)
    parser.add_argument("--channel", choices=("production", "staging"), default="production")
    parser.add_argument("--testflight", choices=("validate", "upload"))
    parser.add_argument("--api-origin", default=os.environ.get(ORIGIN_NAME),
                        help=f"HTTPS origin of the account service. Defaults to {ORIGIN_NAME}")
    parser.add_argument("--profile", type=Path, required=True)
    parser.add_argument("--keychain", type=Path, required=True)
    parser.add_argument("--check-signing", action="store_true")
    parser.add_argument("--version")
    parser.add_argument("--build")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.check_signing:
        profile, _, _ = signing_inputs(args, report=True)
        with installed_profile(args, profile.uuid):
            print("Verified the UUID-named profile in both Xcode caches", flush=True)
        return
    if args.version is None or args.build is None or args.output is None:
        parser.error("packaging requires --version, --build, and --output")
    if not re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", args.version):
        parser.error("expected a numeric X.Y.Z version")
    if not re.fullmatch(r"[1-9][0-9]*", args.build):
        parser.error("expected a positive numeric build number")
    if not re.fullmatch(r"https://[a-z0-9.-]+(:[0-9]+)?", args.api_origin or ""):
        parser.error(f"set {ORIGIN_NAME} or --api-origin to the HTTPS origin of the account service")
    if (args.channel == "staging") != bool(args.testflight):
        parser.error("the staging channel requires --testflight validate or --testflight upload")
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

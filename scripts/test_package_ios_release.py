"""Credential-free regression tests for the TestFlight packager."""

import argparse
from datetime import datetime, timedelta, timezone
from hashlib import sha1
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from uuid import UUID

spec = importlib.util.spec_from_file_location("ios_release", Path(__file__).with_name("package-ios-release.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)

class IOSReleaseTest(unittest.TestCase):
    @unittest.skipUnless(os.environ.get("BOSUN_IOS_UNSIGNED_SOURCE"), "requires the iOS release toolchain")
    def test_unsigned_device_app(self):
        source = Path(os.environ["BOSUN_IOS_UNSIGNED_SOURCE"]).resolve()
        channel = os.environ.get("BOSUN_IOS_UNSIGNED_CHANNEL", "staging")
        self.assertIn(channel, ("production", "staging"))
        version = json.loads((source / "apps/client/nsh.json").read_text())["version"]
        args = argparse.Namespace(source_root=source, channel=channel, version=version, build="1",
                                  api_origin=os.environ[release.ORIGIN_NAME])
        with tempfile.TemporaryDirectory(prefix="bosun-ios-unsigned-", dir=os.environ.get("RUNNER_TEMP")) as directory:
            app = release.build_app(args, Path(directory).resolve())
            self.assertFalse((app / "PlugIns").exists())
            self.assertTrue((app / "Assets.car").is_file())

    def build(self, args, metadata, page=b'"https://api.example.test"', privacy=True):
        """Runs build_app with a stand-in for the Xcode build."""
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)

            def run(argv, *, cwd, env, check):
                self.assertEqual(cwd, args.source_root)
                self.assertNotIn("SDKROOT", env)
                self.assertEqual(argv[:3], ["bun", "scripts/build-ios-app.ts", "device"])
                self.assertEqual(argv[argv.index("--api-origin") + 1], "https://api.example.test")
                assets = argv[argv.index("--out") + 1] / "Bosun.app/web/assets"
                assets.mkdir(parents=True)
                (assets.parent / "index.html").touch()
                (assets / "index.js").write_bytes(page)
                if privacy:
                    manifest = Path(__file__).parents[1] / "apps/ios/PrivacyInfo.xcprivacy"
                    shutil.copy(manifest, assets.parents[1])
                (assets.parents[1] / "Info.plist").write_bytes(plistlib.dumps({
                    "CFBundleIdentifier": release.BUNDLE_ID, "CFBundleVersion": args.build,
                    "CFBundleShortVersionString": args.version, "CFBundleSupportedPlatforms": ["iPhoneOS"],
                    "CFBundleExecutable": "Bosun", "UIDeviceFamily": [1],
                } | metadata))

            with (mock.patch.dict(os.environ, {"SDKROOT": "/fixture/MacOSX.sdk"}),
                  mock.patch.object(release, "read", return_value=b"arm64\n"),
                  mock.patch.object(release.subprocess, "run", side_effect=run)):
                release.build_app(args, work)

    def test_a_build_must_match_its_channel_and_service(self):
        production = {"CFBundleDisplayName": "Bosun Codes", "BosunKeychainPrefix": "dev.bosun"}
        staging = {"CFBundleDisplayName": "Bosun Staging", "BosunKeychainPrefix": "dev.bosun.dev"}
        for channel, metadata in [("production", production), ("staging", staging)]:
            args = argparse.Namespace(source_root=Path("source"), channel=channel, version="0.1.0", build="1",
                                      api_origin="https://api.example.test")
            self.build(args, metadata)
            with self.assertRaisesRegex(ValueError, "display name"):
                self.build(args, staging if channel == "production" else production)
            other = "dev.bosun.dev" if channel == "production" else "dev.bosun"
            with self.assertRaisesRegex(ValueError, "wrong storage namespace"):
                self.build(args, metadata | {"BosunKeychainPrefix": other})
            with self.assertRaisesRegex(ValueError, "another service"):
                self.build(args, metadata, page=b'"https://elsewhere.example.test"')
            with self.assertRaisesRegex(ValueError, "privacy manifest"):
                self.build(args, metadata, privacy=False)
            with self.assertRaisesRegex(ValueError, "bundle metadata"):
                self.build(args, metadata | {"UIDeviceFamily": [1, 2]})

    def test_entitlements_are_only_push_and_the_apps_own_keychain_group(self):
        allowed = {
            "application-identifier": "TEAM.dev.bosun.client",
            "com.apple.developer.team-identifier": "TEAM",
            "get-task-allow": False,
            "beta-reports-active": True,
            "keychain-access-groups": ["TEAM.*"],
            "com.apple.security.application-groups": ["group.fixture"],
        }
        profile = release.SigningProfile("TEAM", "TEAM", allowed, set(), str(UUID(int=1)), datetime.now(timezone.utc))
        signed = release.entitlements_for(profile)
        self.assertEqual(signed["keychain-access-groups"], ["TEAM.dev.bosun.client"])
        self.assertEqual(signed["aps-environment"], "production")
        self.assertNotIn("com.apple.security.application-groups", signed)
        with self.assertRaisesRegex(ValueError, "Keychain group"):
            release.entitlements_for(profile._replace(entitlements=allowed | {"keychain-access-groups": ["OTHER.*"]}))

    @unittest.skipUnless(sys.platform == "darwin", "requires the macOS signing toolchain")
    def test_entitlements_read_back_from_a_real_signature(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = Path(directory) / "fixture"
            subprocess.run(["xcrun", "clang", "-x", "c", "-", "-o", fixture],
                           input=b"int main(void) { return 0; }", check=True)
            expected = {"get-task-allow": False}
            entitlements = fixture.with_suffix(".plist")
            entitlements.write_bytes(plistlib.dumps(expected))
            release.run("codesign", "--force", "--sign", "-", "--entitlements", entitlements, fixture)
            self.assertEqual(release.signed_entitlements(fixture), expected)

    def test_signing_preflight_rejects_invalid_distribution_metadata_and_certificates(self):
        args = argparse.Namespace(profile=Path("profile"), keychain=Path("keychain"))
        certificate = b"synthetic distribution certificate"
        fingerprint = sha1(certificate).hexdigest().upper()
        entitlements = {
            "application-identifier": f"TEAM.{release.BUNDLE_ID}",
            "com.apple.developer.team-identifier": "TEAM",
            "get-task-allow": False,
            "beta-reports-active": True,
            "aps-environment": "production",
        }
        profile = {
            "TeamIdentifier": ["TEAM"],
            "ApplicationIdentifierPrefix": ["TEAM"],
            "Platform": ["iOS"],
            "UUID": str(UUID(int=0xABC)),
            "ExpirationDate": datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(days=1),
            "DeveloperCertificates": [certificate],
            "Entitlements": entitlements,
        }

        def read(*argv):
            if argv[1] == "cms":
                return plistlib.dumps(profile)
            return f'  1) {fingerprint} "Apple Distribution: Synthetic identity"'.encode()

        with mock.patch.object(release, "read", side_effect=read):
            found, identity, name = release.signing_inputs(args)
            self.assertEqual((found.uuid, identity, name),
                             (profile["UUID"], fingerprint, "Apple Distribution: Synthetic identity"))
            for changes, reason in [
                ({"ProvisionedDevices": ["synthetic"]}, "distribution profile"),
                ({"Platform": ["tvOS"]}, "distribution profile"),
                ({"ExpirationDate": datetime(2000, 1, 1)}, "expired"),
                ({"Entitlements": entitlements | {"application-identifier": "TEAM.other"}}, "bundle ID"),
                ({"Entitlements": entitlements | {"aps-environment": "development"}}, "production APNs"),
                ({"DeveloperCertificates": [b"different synthetic certificate"]}, "identity matches"),
            ]:
                with (self.subTest(reason=reason), mock.patch.dict(profile, changes),
                      self.assertRaisesRegex(ValueError, reason)):
                    release.signing_inputs(args)

    def test_export_installs_the_profile_under_xcodes_home_and_cleans_up_on_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            home = work / "account-home"
            locations = [home / "Library/Developer/Xcode/UserData/Provisioning Profiles",
                         home / "Library/MobileDevice/Provisioning Profiles"]
            profile = work / "host.mobileprovision"
            profile.write_bytes(b"synthetic profile")
            args = argparse.Namespace(profile=profile)
            uuid = str(UUID(int=1)).upper()
            locations[0].mkdir(parents=True)
            existing = locations[0] / f"{uuid}.mobileprovision"
            existing.write_bytes(profile.read_bytes())

            def xcodebuild(argv, *, check, env):
                self.assertEqual(argv[:2], ["xcodebuild", "-exportArchive"])
                self.assertTrue(check)
                self.assertEqual(env["HOME"], str(home))
                self.assertNotIn("CFFIXED_USER_HOME", env)
                for location in locations:
                    self.assertEqual((location / f"{uuid}.mobileprovision").read_bytes(), profile.read_bytes())
                raise subprocess.CalledProcessError(1, argv)

            with (mock.patch.dict(os.environ, {"HOME": str(work / "shell-home"), "CFFIXED_USER_HOME": "/fixture"}),
                  mock.patch.object(release.pwd, "getpwuid", return_value=argparse.Namespace(pw_dir=str(home))),
                  mock.patch.object(release.subprocess, "run", side_effect=xcodebuild),
                  self.assertRaises(subprocess.CalledProcessError)):
                release.export_internal(args, work, work / "archive", work / "options",
                                        (work / "fixture.p8", "fixture", "issuer"), uuid)

            self.assertEqual(list(locations[0].iterdir()), [existing])
            self.assertEqual(existing.read_bytes(), profile.read_bytes())
            self.assertEqual(list(locations[1].iterdir()), [])

    def test_profile_path_preflight_preserves_conflicting_files(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            legacy = home / "Library/MobileDevice/Provisioning Profiles"
            modern = home / "Library/Developer/Xcode/UserData/Provisioning Profiles"
            legacy.mkdir(parents=True)
            profile = home / "profile.mobileprovision"
            profile.write_bytes(b"synthetic profile")
            conflict = legacy / "uuid.mobileprovision"
            conflict.write_bytes(b"different installed profile")
            with (mock.patch.object(release.pwd, "getpwuid", return_value=argparse.Namespace(pw_dir=str(home))),
                  self.assertRaisesRegex(ValueError, r"Xcode profile cache.*dev\.bosun\.client")):
                with release.installed_profile(argparse.Namespace(profile=profile), "uuid"):
                    self.fail("a mismatched cache entry must fail preflight")
            self.assertEqual(conflict.read_bytes(), b"different installed profile")
            self.assertEqual(list(legacy.iterdir()), [conflict])
            self.assertEqual(list(modern.iterdir()), [])

    def test_dry_run_validates_without_upload_and_upload_requests_internal_delivery(self):
        for action, expected in [("validate", ["export"]), ("upload", ["export", "upload"])]:
            with self.subTest(action=action), tempfile.TemporaryDirectory() as directory:
                work = Path(directory)
                app = work / "Bosun.app"
                app.mkdir()
                (app / "Info.plist").write_bytes(plistlib.dumps({
                    "CFBundleShortVersionString": "0.1.0", "CFBundleVersion": "7",
                }))
                exports = []

                def export(_args, root, archive, options, _auth, _uuid, output="export"):
                    plist = plistlib.loads(options.read_bytes())
                    self.assertTrue(plist["testFlightInternalTestingOnly"])
                    self.assertFalse(plist["manageAppVersionAndBuildNumber"])
                    self.assertEqual(plist["provisioningProfiles"], {release.BUNDLE_ID: "uuid"})
                    self.assertTrue((archive / "Products/Applications/Bosun.app/Info.plist").is_file())
                    exports.append(plist["destination"])
                    if output == "export":
                        (root / output).mkdir()
                        (root / output / "Bosun.ipa").touch()

                with (mock.patch.object(release, "export_internal", side_effect=export),
                      mock.patch.object(release, "apple_authorization", return_value=(work / "fixture.p8", "fixture", "issuer")),
                      mock.patch.object(release, "verify_staging_export") as verify,
                      mock.patch.object(release.subprocess, "run") as validation):
                    ipa = release.stage_testflight(argparse.Namespace(testflight=action), work, app, "TEAM",
                                                  "Distribution Fixture", "fingerprint", "uuid", {})
                self.assertEqual(exports, expected)
                verify.assert_called_once()
                self.assertEqual(validation.call_count, 1)
                self.assertEqual(validation.call_args.args[0][:4], ["xcrun", "altool", "--validate-app", "-f"])
                self.assertTrue(ipa.is_file())


if __name__ == "__main__":
    unittest.main()

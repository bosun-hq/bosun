"""Credential-free regression tests for the TestFlight packager."""

import argparse
from datetime import datetime, timedelta, timezone
from hashlib import sha1
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from uuid import UUID

spec = importlib.util.spec_from_file_location("ios_release", Path(__file__).with_name("package-ios-release.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
simulator_spec = importlib.util.spec_from_file_location("ios_simulator", Path(__file__).with_name("package-ios-simulator.py"))
simulator = importlib.util.module_from_spec(simulator_spec)
simulator_spec.loader.exec_module(simulator)


class IOSReleaseTest(unittest.TestCase):
    def test_simulator_requires_groups_in_code_as_well_as_linked_entitlements(self):
        with tempfile.TemporaryDirectory() as directory:
            host = Path(directory)
            binary = host / "Bosun"
            (host / "Info.plist").write_bytes(plistlib.dumps({"CFBundleExecutable": binary.name}))
            entitlements = host / "simulator.entitlements"
            groups = ["BOSUNTEST1.dev.bosun.client.dev", "BOSUNTEST1.dev.bosun.notifications"]
            embedded = plistlib.dumps({"keychain-access-groups": groups})
            entitlements.write_bytes(embedded)
            compiled = b"\0".join(group.encode() for group in groups)
            for bad in (compiled, embedded):
                binary.write_bytes(bad)
                with self.assertRaisesRegex(ValueError, "missing its linked or compiled Keychain"):
                    simulator.verify_keychain(host, entitlements, groups)
            binary.write_bytes(compiled + embedded)
            simulator.verify_keychain(host, entitlements, groups)

    @unittest.skipUnless(os.environ.get("BOSUN_IOS_UNSIGNED_SOURCE"), "requires the iOS release toolchain")
    def test_unsigned_device_app_and_widget(self):
        source = Path(os.environ["BOSUN_IOS_UNSIGNED_SOURCE"]).resolve()
        self.assertTrue(os.environ.get("CARGO_TARGET_DIR"), "use a job-owned Cargo target")
        channel = os.environ.get("BOSUN_IOS_UNSIGNED_CHANNEL", "staging")
        self.assertIn(channel, ("production", "staging"))
        version = json.loads((source / "apps/client/nsh.json").read_text())["version"]
        args = argparse.Namespace(source_root=source, channel=channel, version=version, build="1")
        with tempfile.TemporaryDirectory(prefix="bosun-ios-unsigned-", dir=os.environ.get("RUNNER_TEMP")) as directory:
            app, widget = release.build_bundles(args, Path(directory),
                                                "BOSUNTEST1.dev.bosun.notifications", "BOSUNTEST1.dev.bosun.client")
            self.assertEqual(widget.parent.parent, app)

    def test_device_package_does_not_inherit_the_host_sdk(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            args = argparse.Namespace(source_root=work, channel="production", version="0.1.0", build="1")
            stop = subprocess.CalledProcessError(1, ["nsh", "package"])
            with (mock.patch.dict(os.environ, {"SDKROOT": "/fixture/MacOSX.sdk"}),
                  mock.patch.object(release.subprocess, "run", side_effect=stop) as command,
                  self.assertRaises(subprocess.CalledProcessError)):
                release.build_bundles(args, work, "shared-fixture", "private-fixture")
            self.assertNotIn("SDKROOT", command.call_args.kwargs["env"])
            self.assertEqual(command.call_args.args[0][:4],
                             ["bun", release.RELAY_PACKAGER, "nsh", work / "apps/client"])

    def test_staging_entry_pins_the_combined_endpoint_and_cleans_up(self):
        with tempfile.TemporaryDirectory() as directory:
            client = Path(directory)
            with release.client_entry(client, staging=False) as entry:
                self.assertEqual(entry, client)
            with release.client_entry(client, staging=True) as entry:
                self.assertEqual(entry.parent, client)
                self.assertIn('mountClient("wss://relay-staging-preview.6ah33l.apps.douni.one/ws", undefined, true)',
                              entry.read_text())
            self.assertFalse(entry.exists())

    def test_staging_runtime_and_manifest_grant_only_the_staging_host(self):
        with tempfile.TemporaryDirectory() as directory:
            app = Path(directory)
            resources = app / "nsh"
            resources.mkdir()
            runtime = resources / "capabilities.json"
            manifest = resources / "app.json"
            # The development manifest also grants loopback for local account services; staging never keeps it.
            runtime.write_text('{"clipboard":true,"network":{"hosts":["production.invalid","127.0.0.1","localhost"]},"process":{"env":["ENDPOINT"]}}')
            manifest.write_text(json.dumps({"id": release.BUNDLE_ID}))
            release.restrict_staging_capabilities(app, release.BUNDLE_ID)
            expected = {"network": {"hosts": ["relay-staging-preview.6ah33l.apps.douni.one"]}, "process": {"env": []}}
            self.assertEqual(json.loads(runtime.read_text()), {"clipboard": True} | expected)
            self.assertEqual(json.loads(manifest.read_text()), {"id": release.BUNDLE_ID, "capabilities": expected})

    def test_storage_check_accepts_each_namespace_and_rejects_a_mixed_widget(self):
        suffixes = (".activity", ".host-only", ".notifications", ".device-keys")
        staging = (b"dev.bosun.client.dev\0TEAM.dev.bosun.notifications\0"
                   + b"\0".join(f"dev.bosun.dev{suffix}".encode() for suffix in suffixes))
        production = b"dev.bosun.client\0" + b"\0".join(f"dev.bosun{suffix}".encode() for suffix in suffixes)
        release.check_storage_namespace(staging, b"dev.bosun.dev.activity", staging=True)
        release.check_storage_namespace(production, b"dev.bosun.activity", staging=False)
        with self.assertRaisesRegex(ValueError, "wrong storage namespace"):
            release.check_storage_namespace(staging, b"dev.bosun.activity", staging=True)
        with self.assertRaisesRegex(ValueError, "wrong storage namespace"):
            release.check_storage_namespace(staging + production, b"dev.bosun.dev.activity", staging=True)

    def test_entitlements_use_the_existing_keychain_groups_without_an_app_group(self):
        allowed = {
            "application-identifier": "TEAM.dev.bosun.client",
            "com.apple.developer.team-identifier": "TEAM",
            "get-task-allow": False,
            "beta-reports-active": True,
            "keychain-access-groups": ["TEAM.*"],
            "com.apple.security.application-groups": ["group.fixture"],
        }
        groups = ["TEAM.dev.bosun.client", "TEAM.dev.bosun.notifications"]
        signed = release.entitlements_for(allowed, groups)
        self.assertEqual(signed["keychain-access-groups"], groups)
        self.assertNotIn("com.apple.security.application-groups", signed)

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
        args = argparse.Namespace(host_profile=Path("host"), widget_profile=Path("widget"), keychain=Path("keychain"))
        identity = b"synthetic distribution certificate"
        fingerprint = sha1(identity).hexdigest().upper()

        def profile(bundle_id, uuid):
            return {
                "TeamIdentifier": ["TEAM"],
                "ApplicationIdentifierPrefix": ["TEAM"],
                "Platform": ["iOS"],
                "UUID": str(UUID(int=uuid)),
                "ExpirationDate": datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(days=1),
                "DeveloperCertificates": [identity],
                "Entitlements": {
                    "application-identifier": f"TEAM.{bundle_id}",
                    "com.apple.developer.team-identifier": "TEAM",
                    "get-task-allow": False,
                    "beta-reports-active": True,
                    "aps-environment": "production",
                },
            }

        host = profile(release.BUNDLE_ID, 0xABC)
        widget = profile(release.WIDGET_ID, 0xDEF)

        def read(*argv):
            if argv[1] == "cms":
                return plistlib.dumps(host if argv[-1] == args.host_profile else widget)
            return f'  1) {fingerprint} "Apple Distribution: Synthetic identity"'.encode()

        with mock.patch.object(release, "read", side_effect=read):
            host_input, widget_input, signing_identity, _ = release.signing_inputs(args)
            self.assertEqual(signing_identity, fingerprint)
            self.assertEqual(host_input.uuid, host["UUID"])
            self.assertEqual(widget_input.uuid, widget["UUID"])
            for changes, reason in [
                ({"ProvisionedDevices": ["synthetic"]}, "distribution profile"),
                ({"Platform": ["tvOS"]}, "distribution profile"),
                ({"ExpirationDate": datetime(2000, 1, 1)}, "expired"),
                ({"Entitlements": host["Entitlements"]}, "bundle ID"),
                ({"DeveloperCertificates": [b"different synthetic certificate"]}, "identity matches"),
            ]:
                with (self.subTest(reason=reason),
                      mock.patch.dict(widget, changes),
                      self.assertRaisesRegex(ValueError, rf"{reason}.*dev\.bosun\.client\.activity|"
                                                         rf"dev\.bosun\.client\.activity.*{reason}")):
                    release.signing_inputs(args)

    def test_export_installs_both_profiles_under_xcodes_home_and_cleans_up_on_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            home = work / "account-home"
            modern = home / "Library/Developer/Xcode/UserData/Provisioning Profiles"
            legacy = home / "Library/MobileDevice/Provisioning Profiles"
            host, widget = (work / name for name in ("host.mobileprovision", "widget.mobileprovision"))
            host.write_bytes(b"synthetic host")
            widget.write_bytes(b"synthetic widget")
            args = argparse.Namespace(host_profile=host, widget_profile=widget)
            host_uuid, widget_uuid = (str(UUID(int=value)).upper() for value in (1, 2))
            modern.mkdir(parents=True)
            existing = modern / f"{host_uuid}.mobileprovision"
            existing.write_bytes(host.read_bytes())

            def xcodebuild(argv, *, check, env):
                self.assertEqual(argv[:2], ["xcodebuild", "-exportArchive"])
                self.assertTrue(check)
                self.assertEqual(env["HOME"], str(home))
                self.assertNotIn("CFFIXED_USER_HOME", env)
                for location in (legacy, modern):
                    self.assertEqual((location / f"{host_uuid}.mobileprovision").read_bytes(), host.read_bytes())
                    self.assertEqual((location / f"{widget_uuid}.mobileprovision").read_bytes(), widget.read_bytes())
                raise subprocess.CalledProcessError(1, argv)

            with (mock.patch.dict(os.environ, {"HOME": str(work / "shell-home"), "CFFIXED_USER_HOME": "/fixture"}),
                  mock.patch.object(release.pwd, "getpwuid", return_value=argparse.Namespace(pw_dir=str(home))),
                  mock.patch.object(release.subprocess, "run", side_effect=xcodebuild),
                  self.assertRaises(subprocess.CalledProcessError)):
                release.export_internal(args, work, work / "archive", work / "options",
                                        (work / "fixture.p8", "fixture", "issuer"), host_uuid, widget_uuid)

            self.assertEqual(list(modern.iterdir()), [existing])
            self.assertEqual(existing.read_bytes(), host.read_bytes())
            self.assertEqual(list(legacy.iterdir()), [])

    def test_profile_path_preflight_preserves_conflicting_files(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            legacy = home / "Library/MobileDevice/Provisioning Profiles"
            modern = home / "Library/Developer/Xcode/UserData/Provisioning Profiles"
            legacy.mkdir(parents=True)
            host = home / "host.mobileprovision"
            widget = home / "widget.mobileprovision"
            host.write_bytes(b"synthetic host")
            widget.write_bytes(b"synthetic widget")
            conflict = legacy / "widget.mobileprovision"
            conflict.write_bytes(b"different installed profile")
            args = argparse.Namespace(host_profile=host, widget_profile=widget)
            with (mock.patch.object(release.pwd, "getpwuid", return_value=argparse.Namespace(pw_dir=str(home))),
                  self.assertRaisesRegex(ValueError, r"Xcode profile cache.*dev\.bosun\.client\.activity")):
                with release.installed_profiles(args, "host", "widget"):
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

                def export(_args, root, archive, options, _auth, _host, _widget, output="export"):
                    plist = plistlib.loads(options.read_bytes())
                    self.assertTrue(plist["testFlightInternalTestingOnly"])
                    self.assertFalse(plist["manageAppVersionAndBuildNumber"])
                    self.assertEqual(plist["provisioningProfiles"], {release.BUNDLE_ID: "host", release.WIDGET_ID: "widget"})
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
                                                  "Distribution Fixture", "fingerprint", "host", "widget", {})
                self.assertEqual(exports, expected)
                verify.assert_called_once()
                self.assertEqual(validation.call_count, 1)
                self.assertEqual(validation.call_args.args[0][:4], ["xcrun", "altool", "--validate-app", "-f"])
                self.assertTrue(ipa.is_file())

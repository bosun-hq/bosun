"""Build a standard Xcode simulator bundle linked to the native test library."""
import plistlib
import shutil


def project(directory, source, library, group, private_group, role):
    bundle_id = f"dev.bosun.keychain-fixture.{role}"
    directory.mkdir()
    shutil.copy2(source, directory / "SimulatorApp.swift")
    shutil.copy2(library, directory / "libios_keychain_smoke.a")
    with (directory / "Entitlements.plist").open("wb") as file:
        groups = {"writer": [group, private_group], "reader": [group], "outsider": []}[role]
        plistlib.dump({"keychain-access-groups": groups} if groups else {}, file)
    objects = {}

    def add(kind, **fields):
        key = f"{len(objects) + 1:024X}"
        objects[key] = {"isa": kind, **fields}
        return key

    def config(settings):
        build = add("XCBuildConfiguration", name="Debug", buildSettings=settings)
        return add("XCConfigurationList", buildConfigurations=[build], defaultConfigurationName="Debug")

    swift = add("PBXFileReference", path="SimulatorApp.swift", sourceTree="<group>", lastKnownFileType="sourcecode.swift")
    product = add("PBXFileReference", path="Fixture.app", sourceTree="BUILT_PRODUCTS_DIR", explicitFileType="wrapper.application", includeInIndex="0")
    products = add("PBXGroup", children=[product], name="Products", sourceTree="<group>")
    group_id = add("PBXGroup", children=[swift, products], sourceTree="<group>")
    source_file = add("PBXBuildFile", fileRef=swift)
    sources = add("PBXSourcesBuildPhase", buildActionMask="2147483647", files=[source_file], runOnlyForDeploymentPostprocessing="0")
    frameworks = add("PBXFrameworksBuildPhase", buildActionMask="2147483647", files=[], runOnlyForDeploymentPostprocessing="0")
    build_cfg = config({
        "SDKROOT": "iphonesimulator", "SUPPORTED_PLATFORMS": "iphonesimulator",
        "IPHONEOS_DEPLOYMENT_TARGET": "26.0", "TARGETED_DEVICE_FAMILY": "1",
        "PRODUCT_BUNDLE_IDENTIFIER": bundle_id, "PRODUCT_NAME": "Fixture",
        "GENERATE_INFOPLIST_FILE": "YES", "SWIFT_VERSION": "5.0",
        "CODE_SIGN_ENTITLEMENTS": "Entitlements.plist", "CODE_SIGN_IDENTITY": "-",
        "OTHER_LDFLAGS": ["$(inherited)", "$(SRCROOT)/libios_keychain_smoke.a",
                          "-framework", "Security", "-framework", "CoreFoundation", "-lresolv"],
    })
    target = add("PBXNativeTarget", name="Fixture", productName="Fixture", productType="com.apple.product-type.application",
                 productReference=product, buildConfigurationList=build_cfg, buildPhases=[sources, frameworks],
                 buildRules=[], dependencies=[])
    root_cfg = config({"SDKROOT": "iphonesimulator"})
    root = add("PBXProject", attributes={"LastUpgradeCheck": "2700"}, buildConfigurationList=root_cfg,
               compatibilityVersion="Xcode 14.0", developmentRegion="en", hasScannedForEncodings="0",
               knownRegions=["en", "Base"], mainGroup=group_id, productRefGroup=products,
               projectDirPath="", projectRoot="", targets=[target])
    package = directory / "Fixture.xcodeproj"
    package.mkdir()
    with (package / "project.pbxproj").open("wb") as file:
        plistlib.dump({
            "archiveVersion": "1",
            "objectVersion": "56",
            "classes": {},
            "objects": objects,
            "rootObject": root,
        }, file)
    return package, bundle_id

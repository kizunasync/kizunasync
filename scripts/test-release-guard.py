"""Test the release guard on local Git refs and isolated Android publications."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile

GUARD = Path(__file__).with_name("release-guard.sh").resolve()
MAVEN = GUARD.with_name("check-turso-maven.py")
VERSION = "0.2.7-turso.2"
MAIN = "0.3.0-alpha.1"
TIP = "refs/remotes/origin/feat/turso-expo58"


class ReleaseGuard(unittest.TestCase):
    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.repo, text=True).strip()

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name)
        self.git("init", "-q")
        self.git("config", "user.name", "Guard test")
        self.git("config", "user.email", "test@example.invalid")
        self.git("config", "commit.gpgsign", "false")
        self.git("commit", "--allow-empty", "-qm", "base")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("commit", "--allow-empty", "-qm", "merge")
        self.git("update-ref", TIP, "HEAD")
        self.git("tag", "-a", f"v{VERSION}", "-m", "alpha")
        lookup = self.repo / "gh"
        lookup.write_text('#!/bin/sh\ncase "$*" in *"state=closed&base=feat%2Fturso-expo58"*) echo "$MERGED" ;; *) exit 2 ;; esac\n')
        lookup.chmod(0o700)

    def evaluate(self, *, version=VERSION, mode="guard", ok=False, **values):
        sha = self.git("rev-parse", "HEAD")
        tag = f"v{version}"
        output = self.repo / "output"
        output.write_text("")
        (self.repo / "Cargo.toml").write_text(f'[workspace.package]\nversion = "{version}"\n')
        (self.repo / "package.json").write_text('{"version":"' + version + '"}')
        env = dict(os.environ, PATH=f"{self.repo}:{os.environ['PATH']}",
                   GITHUB_EVENT_NAME="push", GITHUB_WORKFLOW="release",
                   GITHUB_REF=f"refs/tags/{tag}", GITHUB_REF_NAME=tag,
                   GITHUB_REPOSITORY="test/repo", GITHUB_SHA=sha, MERGED=sha,
                   GITHUB_ENV=str(output), GITHUB_OUTPUT=str(output), VERSION_INPUT=version,
                   TURSO_GATE="true")
        result = subprocess.run(["bash", GUARD, mode], cwd=self.repo, env={**env, **values},
                                capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode == 0, ok, result.stderr)
        if not ok:
            self.assertEqual(output.read_text(), "")
        return dict(line.split("=", 1) for line in output.read_text().splitlines())

    def test_only_annotated_merged_tip(self):
        self.assertEqual(self.evaluate(ok=True), {"version": VERSION, "turso": "true"})
        self.evaluate(MERGED="")
        self.evaluate(GITHUB_SHA=self.git("rev-parse", "HEAD~1"))
        self.evaluate(GITHUB_REF="refs/heads/feat/turso-expo58")
        self.git("tag", "v0.2.7-turso.3")
        self.evaluate(version="0.2.7-turso.3")
        self.git("update-ref", TIP, "HEAD~1")
        self.evaluate()

    def test_channel_boundary(self):
        for version in ("0.2.7-turso.0", "0.2.7-turso.02", "0.2.7-Turso.2",
                        "0.2.7-turso.2.latest", "1.0.0-turso.1"):
            self.evaluate(mode="publisher", version=version)
        self.evaluate(mode="publisher", GITHUB_EVENT_NAME="workflow_dispatch")
        self.evaluate(mode="publisher", TURSO_GATE="false")
        self.evaluate(mode="publisher", VERSION_INPUT="0.2.7-turso.3")
        self.assertEqual(self.evaluate(mode="publisher", ok=True), {
            "VERSION": VERSION, "TURSO": "true", "NPM_TAG": "turso", "SWIFT_BRANCH": "turso"
        })

    def test_main_guard_stays_in_effect(self):
        self.git("tag", "v1.0.0")
        self.evaluate(version="1.0.0")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.assertEqual(self.evaluate(version="1.0.0", ok=True)["turso"], "false")
        self.assertEqual(self.evaluate(version="1.0.0", ok=True, mode="publisher",
                                       TURSO_GATE="false")["NPM_TAG"], "latest")

    def test_mainline_alpha_cannot_use_pilot_publishers(self):
        version = MAIN
        self.git("tag", "-a", f"v{version}", "-m", "mainline alpha")
        self.evaluate(version=version)
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.assertEqual(self.evaluate(version=version, ok=True), {"version": version, "turso": "false"})
        self.evaluate(mode="publisher", version=version, TURSO_GATE="true")
        self.assertEqual(self.evaluate(mode="publisher", version=version, TURSO_GATE="false", ok=True), {
            "VERSION": version, "TURSO": "false", "NPM_TAG": "alpha", "SWIFT_BRANCH": "main"
        })


class MavenGuard(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name)

    def stage(self, version=MAIN, suffix="", *, dep_suffix=None, omit_abi=None, extra_library=None):
        client = f"kizunasync{suffix}"
        engine = f"kizunasync-engine{suffix}"
        for name in (client, engine):
            directory = self.repo / "com/kizunasync" / name / version
            directory.mkdir(parents=True, exist_ok=True)
            base = f"{name}-{version}"
            aar = directory / f"{base}.aar"
            with zipfile.ZipFile(aar, "w") as archive:
                archive.writestr("AndroidManifest.xml", "<manifest/>")
                archive.writestr("classes.jar", "classes")
                if name == engine:
                    for abi in ("arm64-v8a", "armeabi-v7a", "x86_64"):
                        if abi != omit_abi:
                            archive.writestr(f"jni/{abi}/libkizunasync_ffi.so", abi)
                    if extra_library:
                        archive.writestr(f"jni/arm64-v8a/{extra_library}", "unused")
            component = {"group": "com.kizunasync", "module": name, "version": version}
            variant = {"files": [{"name": aar.name, "url": aar.name, "size": aar.stat().st_size,
                                  "sha256": hashlib.sha256(aar.read_bytes()).hexdigest()}]}
            deps = ""
            if name == client:
                dependency = engine if dep_suffix is None else f"kizunasync-engine{dep_suffix}"
                deps = (f"<dependency><groupId>com.kizunasync</groupId><artifactId>{dependency}</artifactId>"
                        f"<version>{version}</version></dependency>")
                variant["dependencies"] = [{"group": "com.kizunasync", "module": dependency,
                                            "version": {"requires": version}}]
            (directory / f"{base}.pom").write_text(
                f"<project><groupId>com.kizunasync</groupId><artifactId>{name}</artifactId>"
                f"<version>{version}</version><dependencies>{deps}</dependencies></project>")
            (directory / f"{base}.module").write_text(json.dumps({"component": component, "variants": [variant]}))

    def verify(self, version=MAIN, main=True, error=None):
        args = [sys.executable, MAVEN, self.repo, version]
        if main:
            args.append("--main")
        result = subprocess.run(args, capture_output=True, text=True, check=False)
        if error:
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(error, result.stderr)
        else:
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.count("Verified com.kizunasync:"), 2)

    def test_channels_and_versions_must_match(self):
        self.stage()
        self.stage(VERSION, "-turso")
        self.verify()
        self.verify(VERSION, main=False)
        self.verify(VERSION, error="Invalid mainline version")
        self.verify(main=False, error="Invalid Turso version")
        self.stage(MAIN, "-turso")
        self.verify(error="Unexpected Maven coordinates")

    def test_client_cannot_use_an_engine_from_the_other_channel(self):
        self.stage(dep_suffix="-turso")
        self.verify(error="Unexpected engine dependency")
        self.stage(VERSION, "-turso", dep_suffix="")
        self.verify(VERSION, main=False, error="Unexpected engine dependency")

    def test_engine_must_contain_each_supported_native_library(self):
        self.stage(omit_abi="arm64-v8a")
        self.verify(error="jni/arm64-v8a/libkizunasync_ffi.so")

    def test_mainline_engine_must_only_include_the_app_library(self):
        self.stage(extra_library="libturso_sync_sdk_kit.so")
        self.verify(error="Unexpected native libraries")

    def test_gradle_must_match_the_pom_and_the_actual_bytes(self):
        self.stage()
        client = self.repo / "com/kizunasync/kizunasync" / MAIN
        module = next(client.glob("*.module"))
        original = module.read_text()
        module.write_text(original.replace("kizunasync-engine", "kizunasync-engine-turso"))
        self.verify(error="Unexpected Gradle engine dependency")
        module.write_text(original)
        with zipfile.ZipFile(next(client.glob("*.aar")), "a") as archive:
            archive.writestr("extra", "changed")
        self.verify(error="Gradle metadata disagrees")


if __name__ == "__main__":
    unittest.main()

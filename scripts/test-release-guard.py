"""Run the release guard against local Git refs and a stub PR lookup."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

GUARD = Path(__file__).with_name("release-guard.sh").resolve()
VERSION = "0.2.7-turso.2"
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


if __name__ == "__main__":
    unittest.main()

"""Verify the staged Android client and native engine before signing."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import xml.etree.ElementTree as ET
import zipfile

GROUP = "com.kizunasync"


def check_aar(path, variants, engine, main):
    with zipfile.ZipFile(path) as archive:
        required = {"AndroidManifest.xml", "classes.jar"}
        if engine:
            required.update(f"jni/{abi}/libkizunasync_ffi.so"
                            for abi in ("arm64-v8a", "armeabi-v7a", "x86_64"))
        for name in required:
            if archive.getinfo(name).file_size == 0:
                raise ValueError(f"Empty {name} in {path.name}")
        if main:
            native = sorted(name for name in archive.namelist() if name.endswith(".so"))
            if native != sorted(name for name in required if name.endswith(".so")):
                raise ValueError(f"Unexpected native libraries in {path.name}: {native}")

    with path.open("rb") as stream:
        digest = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    files = [entry for variant in variants for entry in variant.get("files", [])
             if entry["name"].endswith(".aar") or entry["url"].endswith(".aar")]
    expected = (path.name, path.name, path.stat().st_size, digest.hexdigest())
    if not files or any((f["name"], f["url"], f["size"], f["sha256"]) != expected for f in files):
        raise ValueError(f"Gradle metadata disagrees with {path.name}")


def verify(repo, version, main=False):
    if main:
        if not re.fullmatch(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?", version) or "turso" in version.lower():
            raise ValueError(f"Invalid mainline version {version}")
    elif not re.fullmatch(r"0\.2\.7-turso\.[1-9][0-9]*", version):
        raise ValueError(f"Invalid Turso version {version}")
    suffix = "" if main else "-turso"
    client = "kizunasync" + suffix
    engine = "kizunasync-engine" + suffix
    root = Path(repo) / "com/kizunasync"
    published = {p.parent.name for p in root.glob(f"*/{version}") if p.is_dir()}
    if published != {client, engine}:
        raise ValueError(f"Unexpected Maven coordinates for {version}: {sorted(published)}")

    for name in (client, engine):
        directory = root / name / version
        base = f"{name}-{version}"
        pom = ET.parse(directory / f"{base}.pom").getroot()
        coordinate = tuple(pom.findtext("{*}" + key) for key in ("groupId", "artifactId", "version"))
        if coordinate != (GROUP, name, version):
            raise ValueError(f"Unexpected publication {coordinate}")
        dependencies = {
            (dep.findtext("{*}artifactId"), dep.findtext("{*}version"))
            for dep in pom.findall("./{*}dependencies/{*}dependency")
            if dep.findtext("{*}groupId") == GROUP
        }
        expected = {(engine, version)} if name == client else set()
        if dependencies != expected:
            raise ValueError(f"Unexpected engine dependency in {name}: {dependencies}")
        metadata = json.loads((directory / f"{base}.module").read_text())
        component = metadata["component"]
        if (component["group"], component["module"], component["version"]) != coordinate:
            raise ValueError(f"Gradle metadata disagrees with {coordinate}")
        dependencies = {
            (dep["module"], dep["version"]["requires"])
            for variant in metadata["variants"] for dep in variant.get("dependencies", [])
            if dep["group"] == GROUP
        }
        if dependencies != expected:
            raise ValueError(f"Unexpected Gradle engine dependency in {name}: {dependencies}")
        check_aar(directory / f"{base}.aar", metadata["variants"], name == engine, main)
        print(f"Verified {GROUP}:{name}:{version}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("repo")
    parser.add_argument("version")
    parser.add_argument("--main", action="store_true")
    verify(**vars(parser.parse_args()))

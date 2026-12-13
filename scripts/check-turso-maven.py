"""Refuse Turso publications that can change the regular Android channel."""
import json
from pathlib import Path
import re
import sys
import xml.etree.ElementTree as ET

GROUP = "com.kizunasync"
CLIENT = "kizunasync-turso"
ENGINE = "kizunasync-engine-turso"


def verify(repo, version):
    if not re.fullmatch(r"0\.2\.7-turso\.[1-9][0-9]*", version):
        raise ValueError(f"Invalid Turso version {version}")
    root = Path(repo) / "com/kizunasync"
    published = {p.parent.name for p in root.glob(f"*/{version}") if p.is_dir()}
    if published != {CLIENT, ENGINE}:
        raise ValueError(f"Unexpected Maven coordinates for {version}: {sorted(published)}")

    for name in (CLIENT, ENGINE):
        directory = root / name / version
        base = f"{name}-{version}"
        if (directory / f"{base}.aar").stat().st_size == 0:
            raise ValueError(f"Empty AAR for {name}")
        pom = ET.parse(directory / f"{base}.pom").getroot()
        coordinate = tuple(pom.findtext("{*}" + key) for key in ("groupId", "artifactId", "version"))
        if coordinate != (GROUP, name, version):
            raise ValueError(f"Unexpected publication {coordinate}")
        dependencies = {
            (dep.findtext("{*}artifactId"), dep.findtext("{*}version"))
            for dep in pom.findall("./{*}dependencies/{*}dependency")
            if dep.findtext("{*}groupId") == GROUP
        }
        expected = {(ENGINE, version)} if name == CLIENT else set()
        if dependencies != expected:
            raise ValueError(f"Unexpected engine dependency in {name}: {dependencies}")
        module = directory / f"{base}.module"
        if module.is_file():
            metadata = json.loads(module.read_text())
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
        print(f"Verified {GROUP}:{name}:{version}")


if __name__ == "__main__":
    verify(*sys.argv[1:])

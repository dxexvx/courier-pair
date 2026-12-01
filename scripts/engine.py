"""Fetch a pinned Syncthing engine and its distribution notices."""
import argparse
import hashlib
import os
from pathlib import Path
import platform
import shutil
import sys
import tempfile
from urllib.request import urlopen
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
VERSION = "2.1.7"
TARGETS = {
    "darwin-arm64": ("macos-arm64", "2df075b463231a307c91da657157beaed06383a941ba7ea04d33d536e3c4af38"),
    "darwin-x64": ("macos-amd64", "b8be90176d0f24daebae7b5aaddac52ebfae395df6d99f5e0e54656db00868cb"),
    "win32-x64": ("windows-amd64", "3ce7da770f546a8d02b65b2e7ee31f2a3b8b7c3f990ede045590cca4172ecfe1"),
}


def install(target):
    upstream, checksum = TARGETS[target]
    name = f"syncthing-{upstream}-v{VERSION}.zip"
    binary = "syncthing.exe" if target.startswith("win32") else "syncthing"
    out = ROOT / "vendor" / target
    out.mkdir(parents=True, exist_ok=True)
    # The archive, including its notices, is verified on every build.
    cache = ROOT / ".build" / name
    cache.parent.mkdir(exist_ok=True)
    if not cache.exists() or hashlib.sha256(cache.read_bytes()).hexdigest() != checksum:
        url = f"https://github.com/syncthing/syncthing/releases/download/v{VERSION}/{name}"
        with tempfile.NamedTemporaryFile(dir=cache.parent, delete=False) as tmp:
            part = Path(tmp.name)
            try:
                with urlopen(url, timeout=90) as stream:
                    shutil.copyfileobj(stream, tmp)
            except BaseException:
                part.unlink(missing_ok=True)
                raise
        if hashlib.sha256(part.read_bytes()).hexdigest() != checksum:
            part.unlink()
            raise ValueError("Engine download failed its SHA-256 check")
        os.replace(part, cache)
    with ZipFile(cache) as archive:
        for filename in (binary, "LICENSE.txt", "AUTHORS.txt"):
            member = f"syncthing-{upstream}-v{VERSION}/{filename}"
            (out / filename).write_bytes(archive.read(member))
    (out / binary).chmod(0o755)
    print(f"{target} Syncthing {VERSION} SHA-256 verified", flush=True)


if __name__ == "__main__":
    native = f"{sys.platform}-{'arm64' if platform.machine().lower() in ('arm64', 'aarch64') else 'x64'}"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("targets", nargs="*")
    for selected in parser.parse_args().targets or [native]:
        if selected not in TARGETS:
            parser.error(f"Unknown target {selected}")
        install(selected)

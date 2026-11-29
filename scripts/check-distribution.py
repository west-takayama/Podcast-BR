"""Validate the public distribution, including the contents of source archives."""
import hashlib
import re
import sys
import tarfile
from pathlib import Path, PurePosixPath

root = Path(sys.argv[1] if len(sys.argv) > 1 else "dist")
wasm = root / "codec/studio.wasm"
expected = "258652fbf046878077ff8dc2e2e54f3b55d8d22be8db50c34e1f0670e0bf5191"
forbidden = re.compile(
    r"(^|/)(station|private-audio|\.env(?:\.[^/]+)?)(/|$)|"
    r"\.(mp[34]|wav|m4[av]|webm|mov|aac|flac|opus|ogg|caf|aiff|pem|p12|key|map)$", re.I,
)
secret = re.compile(
    rb"AIza[A-Za-z0-9_-]{35}|GOCSPX-[A-Za-z0-9_-]{20,}|"
    rb"github_pat_[A-Za-z0-9_]{30,}|-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----",
)

def verify(name, data):
    if forbidden.search(name) or secret.search(data):
        raise SystemExit(f"Forbidden distribution content: {name}")

for path in root.rglob("*"):
    if path.is_file():
        relative = path.relative_to(root).as_posix()
        verify(relative, path.read_bytes())

assert (root / "codec/lame.mjs").is_file()
assert hashlib.sha256(wasm.read_bytes()).hexdigest() == expected
main_worker, = (root / "assets").glob("encoder.worker-*.js")
mp3_worker, = (root / "assets").glob("encode.worker-*.js")
assert mp3_worker.name in main_worker.read_text()
assert "../codec/lame.mjs" in mp3_worker.read_text()
assert all(b"AGFzbQEAAA" not in path.read_bytes() for path in (root / "assets").glob("*.js"))
sources = root / "licenses/sources"
for filename in ("lame-bridge.c", "rebuild-lame.sh"):
    assert (sources / filename).stat().st_size > 0
for archive_name, required in (
    ("lame-3.100-build-source.tar.gz", {"lame-3.100/COPYING", "lame-3.100/libmp3lame/lame.c"}),
    ("mp3-wrapper-source.tar.gz", {"packages/mp3-encoder/src/index.ts", "packages/mp3-encoder/src/encode.worker.ts"}),
):
    with tarfile.open(sources / archive_name) as archive:
        for member in archive:
            name = PurePosixPath(member.name)
            assert not name.is_absolute() and ".." not in name.parts
            assert member.isdir() or member.isfile(), member.name
            if member.isfile():
                verify(member.name, archive.extractfile(member).read())
                required.discard(member.name)
    assert not required, required

for path in (main_worker, mp3_worker, wasm):
    print(f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.relative_to(root)}")

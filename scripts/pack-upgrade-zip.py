"""Speed up packaging a matching upgrade. Requires the bundled CPython 3.14.

Only reuse compressed data after a byte comparison. Always rebuild headers,
paths, offsets and the ZIP64 central directory with the standard library.
"""
import os
import sys
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

BLOCK = 1024 * 1024


def files(root):
    for current, dirs, names in os.walk(root):
        if "__pycache__" in dirs:
            dirs.remove("__pycache__")
        for name in names:
            path = Path(current, name)
            yield path, path.relative_to(root).as_posix(), path.stat().st_size


def read_small(item):
    path, rel, size = item
    return path, rel, path.read_bytes() if size < BLOCK else None


def reuse_large(path, previous, raw, entry, dest, name):
    # zipfile.open validates the old local header. Its payload follows immediately.
    with previous.open(entry) as old, path.open("rb") as current:
        start = previous.fp.tell()
        while True:
            data = current.read(BLOCK)
            if data != old.read(BLOCK):
                raise ValueError(f"Full/upgrade payload differs at {name}")
            if not data:
                break
    info = zipfile.ZipInfo(name, entry.date_time)
    info.compress_type = entry.compress_type
    info.CRC = entry.CRC
    info.file_size = entry.file_size
    info.compress_size = entry.compress_size
    info.header_offset = dest.fp.tell()
    dest.fp.write(info.FileHeader())
    raw.seek(start)
    remaining = info.compress_size
    while remaining:
        buf = raw.read(min(BLOCK, remaining))
        if not buf:
            raise EOFError(name)
        dest.fp.write(buf)
        remaining -= len(buf)
    dest.start_dir = dest.fp.tell()
    dest.filelist.append(info)
    dest.NameToInfo[name] = info


def pack(root, full, output):
    required = (3, 14)
    if sys.implementation.name != "cpython" or sys.version_info[:2] != required:
        raise ValueError(f"Use bundled CPython {required[0]}.{required[1]} for ZIP entry reuse")
    if root.name != full.stem + "-upgrade":
        raise ValueError(f"Expected upgrade folder {full.stem}-upgrade, got {root.name}")
    total = 0
    with (zipfile.ZipFile(full) as previous, full.open("rb") as raw,
          zipfile.ZipFile(output, "x", zipfile.ZIP_DEFLATED, compresslevel=9) as dest,
          ThreadPoolExecutor(max_workers=5) as pool):
        for path, rel, small in pool.map(read_small, files(root), buffersize=24):
            name = root.name + "/" + rel
            if small is not None:
                dest.writestr(name, small)
            elif rel.startswith("payload/"):
                entry = previous.getinfo(full.stem + "/" + rel.removeprefix("payload/"))
                if entry.compress_type not in (zipfile.ZIP_DEFLATED, zipfile.ZIP_STORED) or entry.flag_bits & 1:
                    raise ValueError("Unexpected compression type or encrypted entry")
                reuse_large(path, previous, raw, entry, dest, name)
                total += entry.file_size
            else:
                dest.write(path, name)
    print("Verified and reused compression for", total, "bytes")


if __name__ == "__main__":
    pack(*map(Path, sys.argv[1:]))

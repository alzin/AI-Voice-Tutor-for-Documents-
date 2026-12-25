"""Reads a remote PDF by HTTP range instead of downloading it whole.

Every /extract-pages request used to pull the entire file from object storage
to render one page. With one page per request and many instances, a 30 MB
document was transferred once per request — and once more per retry.

PDFium only needs the cross-reference table plus the objects of the pages it
renders, so `RemotePdf` exposes the file as a seekable stream and fetches small
blocks on demand (`Range: bytes=a-b`). PDFium hops around the file in 512-byte
reads to walk the page tree, then reads a page's content front to back, so the
blocks are small and a sequential run doubles its read-ahead each time: hops
stay cheap and a large image still arrives in a handful of requests. Blocks are
kept in memory and shared by every request for the same object on this
instance.

If the server ignores `Range` and answers 200 with the full body, that body is
kept and served from memory — the old behaviour, as a fallback.
"""

from __future__ import annotations

import hashlib
import io
import logging
import os
import threading
import time
import urllib.request
from urllib.parse import urlparse

log = logging.getLogger("remote-pdf")

_ALLOWED_SCHEMES = {"http", "https"}
_MAX_PDF_BYTES = int(os.getenv("OCR_MAX_PDF_BYTES", str(200 * 1024 * 1024)))
_DOWNLOAD_TIMEOUT_S = float(os.getenv("OCR_DOWNLOAD_TIMEOUT_S", "60"))
_BLOCK_BYTES = max(4 * 1024, int(os.getenv("OCR_RANGE_BLOCK_BYTES", str(32 * 1024))))
# Most blocks one range request may cover once a sequential run has ramped up.
_MAX_WINDOW_BLOCKS = max(1, int(os.getenv("OCR_RANGE_MAX_BYTES", str(1024 * 1024))) // _BLOCK_BYTES)
_CACHE_TTL_S = float(os.getenv("OCR_PDF_CACHE_TTL_S", "300"))
_CACHE_MAX = max(1, int(os.getenv("OCR_PDF_CACHE_MAX", "4")))

# Comma-separated host names (or parent domains) PDFs may be fetched from, e.g.
# "s3.ap-northeast-1.amazonaws.com". Empty means any host, as before.
_ALLOWED_HOSTS = [
    host.strip().lower()
    for host in os.getenv("OCR_ALLOWED_URL_HOSTS", "").split(",")
    if host.strip()
]


class RemotePdf:
    """One remote object: its size, and the blocks fetched so far."""

    def __init__(self, key: str, url: str) -> None:
        self.key = key
        self._url = url
        self._lock = threading.Lock()
        self._size: int | None = None
        self._blocks: dict[int, bytes] = {}
        self._whole: bytes | None = None
        # Read-ahead state: where the last fetch ended, and how wide it was.
        self._next_index = -1
        self._window = 1
        self.expires_at = time.time() + _CACHE_TTL_S
        self.bytes_fetched = 0
        self.requests_made = 0

    def refresh(self, url: str) -> None:
        """A newer presigned URL for the same object replaces an older one."""
        with self._lock:
            self._url = url
        self.expires_at = time.time() + _CACHE_TTL_S

    @property
    def size(self) -> int:
        with self._lock:
            if self._size is None:
                self._fetch(0)
            assert self._size is not None
            return self._size

    def open(self) -> "RemotePdfStream":
        return RemotePdfStream(self)

    def fingerprint(self) -> str:
        """Same recipe the service has always used: size + head + tail bytes."""
        n = self.size
        sample = min(4096, n)
        h = hashlib.sha1()
        h.update(str(n).encode())
        h.update(self.read_at(0, sample))
        h.update(self.read_at(n - sample, sample))
        return h.hexdigest()

    def read_at(self, offset: int, length: int) -> bytes:
        size = self.size
        if offset >= size or length <= 0:
            return b""
        end = min(size, offset + length)
        with self._lock:
            if self._whole is not None:
                return self._whole[offset:end]
            parts: list[bytes] = []
            for index in range(offset // _BLOCK_BYTES, (end - 1) // _BLOCK_BYTES + 1):
                block = self._blocks.get(index)
                if block is None:
                    self._fetch(index)
                    if self._whole is not None:
                        return self._whole[offset:end]
                    block = self._blocks[index]
                start = index * _BLOCK_BYTES
                parts.append(block[max(0, offset - start) : end - start])
            return b"".join(parts)

    def _fetch(self, index: int) -> None:
        """Fetches block `index` plus read-ahead in one request. Caller holds the lock."""
        # Continuing right where the last fetch stopped means a sequential
        # read: widen the window. Anything else is a hop: one block.
        self._window = (
            min(self._window * 2, _MAX_WINDOW_BLOCKS) if index == self._next_index else 1
        )
        count = 1
        while count < self._window and (index + count) not in self._blocks:
            count += 1
        self._next_index = index + count

        start = index * _BLOCK_BYTES
        stop = start + count * _BLOCK_BYTES - 1
        if self._size is not None:
            stop = min(stop, self._size - 1)
        request = urllib.request.Request(
            self._url, method="GET", headers={"Range": f"bytes={start}-{stop}"}
        )
        try:
            with urllib.request.urlopen(request, timeout=_DOWNLOAD_TIMEOUT_S) as response:
                self.requests_made += 1
                if response.status == 206:
                    total = _total_from_content_range(response.headers.get("Content-Range"))
                    if total is None:
                        raise ValueError("range response without a total size")
                    if total > _MAX_PDF_BYTES:
                        raise ValueError(f"pdf exceeds {_MAX_PDF_BYTES} byte limit")
                    self._size = total
                    data = _read_capped(response, count * _BLOCK_BYTES)
                    self.bytes_fetched += len(data)
                    for i in range(count):
                        piece = data[i * _BLOCK_BYTES : (i + 1) * _BLOCK_BYTES]
                        if not piece:
                            break
                        self._blocks[index + i] = piece
                    if index not in self._blocks:
                        raise ValueError("range response was empty")
                    return

                # No range support: the body is the whole file.
                declared = response.headers.get("Content-Length")
                if declared is not None and int(declared) > _MAX_PDF_BYTES:
                    raise ValueError(f"pdf exceeds {_MAX_PDF_BYTES} byte limit")
                data = _read_capped(response, _MAX_PDF_BYTES)
                self.bytes_fetched += len(data)
                self._whole = data
                self._size = len(data)
                self._blocks.clear()
                log.info("server ignored Range · downloaded whole pdf (%d bytes)", len(data))
        except (OSError, ValueError) as error:
            raise ValueError(f"failed to fetch pdf: {error}") from error


class RemotePdfStream(io.RawIOBase):
    """Seekable read-only view PDFium reads from. Cheap; one per document open."""

    def __init__(self, source: RemotePdf) -> None:
        super().__init__()
        self._source = source
        self._position = 0

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return True

    def tell(self) -> int:
        return self._position

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        if whence == io.SEEK_SET:
            position = offset
        elif whence == io.SEEK_CUR:
            position = self._position + offset
        elif whence == io.SEEK_END:
            position = self._source.size + offset
        else:
            raise ValueError(f"unsupported whence: {whence}")
        self._position = max(0, position)
        return self._position

    def readinto(self, buffer) -> int:
        data = self._source.read_at(self._position, len(buffer))
        buffer[: len(data)] = data
        self._position += len(data)
        return len(data)


_cache: dict[str, RemotePdf] = {}
_cache_lock = threading.Lock()


def open_remote_pdf(url: str) -> RemotePdf:
    """The shared `RemotePdf` for this object, creating it on first sight."""
    parsed = urlparse(url)
    if parsed.scheme not in _ALLOWED_SCHEMES:
        raise ValueError(f"unsupported url scheme: {parsed.scheme or '(none)'}")
    host = (parsed.hostname or "").lower()
    if _ALLOWED_HOSTS and not any(
        host == allowed or host.endswith("." + allowed) for allowed in _ALLOWED_HOSTS
    ):
        raise ValueError("url host is not allowed")

    key = f"{parsed.netloc}{parsed.path}"
    now = time.time()
    with _cache_lock:
        for stale in [k for k, entry in _cache.items() if entry.expires_at < now]:
            _cache.pop(stale, None)
        entry = _cache.get(key)
        if entry is not None:
            entry.refresh(url)
            return entry
        while len(_cache) >= _CACHE_MAX:
            oldest = min(_cache, key=lambda k: _cache[k].expires_at)
            _cache.pop(oldest, None)
        entry = RemotePdf(key, url)
        _cache[key] = entry
        return entry


def _total_from_content_range(header: str | None) -> int | None:
    # "bytes 0-1048575/31457280"
    if not header or "/" not in header:
        return None
    total = header.rsplit("/", 1)[1].strip()
    return int(total) if total.isdigit() else None


def _read_capped(response, limit: int) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = response.read(1 << 16)
        if not chunk:
            break
        total += len(chunk)
        if total > limit:
            raise ValueError(f"pdf exceeds {limit} byte limit")
        chunks.append(chunk)
    return b"".join(chunks)

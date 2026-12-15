"""Local image understanding (spec §7.2): embeddings and perceptual hashes.

Chronicle must never depend on external AI services, so the visual pipeline
degrades in two steps, mirroring the Phase 2 Ollama pattern:

1. *Semantic embeddings* — used for text-to-image ("photos of ramen") and
   image-to-image similarity. Enabled only when the operator configures an
   open_clip model (``CHRONICLE_IMAGE_EMBEDDING_MODEL``, e.g. ``ViT-B-32``
   with pretrained weights such as ``laion2b_s34b_b79k``). open_clip and
   torch are optional dependencies: on the Oracle VM they are affordable, in
   lightweight installs the import fails and Chronicle continues without
   semantic search.

2. *Perceptual hashes* (dHash, always available — Pillow only). These give
   near-duplicate and lightly-edited-copy similarity without any model, and
   keep working when no embedding backend is configured.

Every function therefore answers "is semantic search available?" so callers
can report it honestly in the UI instead of failing (spec §6.4: uncertain or
incomplete results are clearly identified).
"""
from __future__ import annotations

import hashlib
import logging
import os
from pathlib import Path

from PIL import Image

logger = logging.getLogger("chronicle.vision")

# dHash grid: compare 9x8 -> 72 comparisons? No: standard dHash is 9x8 pixels
# producing 8x8 = 64 bits. Small enough to store as hex, distinctive enough
# for near-duplicate detection.
_DHASH_SIZE = 8

_embedder: dict | None = None
_embedder_failed = False


def sha256_of(path: Path) -> str:
    """Content hash used for de-duplication and cache keys."""
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def dhash(path: Path) -> str | None:
    """64-bit difference hash as 16 hex chars; None when Pillow cannot read."""
    try:
        with Image.open(path) as image:
            width, height = (_DHASH_SIZE + 1, _DHASH_SIZE)
            grayscale = image.convert("L").resize((width, height))
            pixels = grayscale.tobytes()
    except Exception:  # noqa: BLE001 — any decoder/format problem means "no hash"
        return None
    bits = 0
    for row in range(_DHASH_SIZE):
        for col in range(_DHASH_SIZE):
            left = pixels[row * width + col]
            right = pixels[row * width + col + 1]
            bits = (bits << 1) | (1 if left > right else 0)
    return f"{bits:016x}"


def dhash_similarity(a: str | None, b: str | None) -> float | None:
    """1.0 = identical hash, 0.0 = opposite; None when either hash is absent."""
    if not a or not b:
        return None
    distance = bin(int(a, 16) ^ int(b, 16)).count("1")
    return 1.0 - distance / 64.0


# ---------------------------------------------------------------------------
# Optional semantic embedder (open_clip)


def _load_embedder() -> dict | None:
    """Import open_clip + torch lazily and load the configured model.

    Returns {"model", "tokenizer", "preprocess", "device", "name"} or None.
    Failures are logged once and cached: a broken configuration must not
    slow every request down with repeated import attempts.
    """
    global _embedder, _embedder_failed
    if _embedder is not None:
        return _embedder
    if _embedder_failed:
        return None

    model_name = os.environ.get("CHRONICLE_IMAGE_EMBEDDING_MODEL", "").strip()
    if not model_name:
        _embedder_failed = True
        return None
    pretrained = os.environ.get("CHRONICLE_IMAGE_EMBEDDING_PRETRAINED", "openai").strip()
    try:
        import open_clip
        import torch

        device = "cuda" if torch.cuda.is_available() else "cpu"
        model, _, preprocess = open_clip.create_model_and_transforms(
            model_name, pretrained=pretrained, device=device
        )
        model.eval()
        tokenizer = open_clip.get_tokenizer(model_name)
        _embedder = {
            "model": model,
            "tokenizer": tokenizer,
            "preprocess": preprocess,
            "device": device,
            "name": f"open_clip:{model_name}:{pretrained}",
        }
        logger.info("image embedder ready: %s on %s", _embedder["name"], device)
        return _embedder
    except Exception as exc:  # noqa: BLE001 — optional stack, degrade to dHash
        logger.warning(
            "image embedder unavailable (%s); visual search falls back to "
            "perceptual hashes",
            exc,
        )
        _embedder_failed = True
        return None


def embedding_model_name() -> str | None:
    embedder = _load_embedder()
    return str(embedder["name"]) if embedder else None


def embed_images(paths: list[Path]) -> list[list[float] | None]:
    """Embed images with the configured model; None per image on failure."""
    embedder = _load_embedder()
    if embedder is None:
        return [None] * len(paths)
    import torch

    model = embedder["model"]
    preprocess = embedder["preprocess"]
    device = embedder["device"]
    results: list[list[float] | None] = []
    batch: list = []
    batch_slots: list[int] = []
    for slot, path in enumerate(paths):
        try:
            with Image.open(path) as image:
                batch.append(preprocess(image.convert("RGB")))
            batch_slots.append(slot)
            results.append(None)
        except Exception:  # noqa: BLE001
            results.append(None)
        if len(batch) == 16:
            with torch.no_grad():
                tensors = torch.stack(batch).to(device)
                vectors = model.encode_image(tensors)
                vectors = vectors / vectors.norm(dim=-1, keepdim=True)
            for offset, vector in zip(batch_slots, vectors.tolist()):
                results[offset] = vector
            batch, batch_slots = [], []
    if batch:
        with torch.no_grad():
            tensors = torch.stack(batch).to(device)
            vectors = model.encode_image(tensors)
            vectors = vectors / vectors.norm(dim=-1, keepdim=True)
        for offset, vector in zip(batch_slots, vectors.tolist()):
            results[offset] = vector
    return results


def embed_text(text: str) -> list[float] | None:
    """Embed a query string with the configured model, or None."""
    embedder = _load_embedder()
    if embedder is None:
        return None
    try:
        import torch

        tokens = embedder["tokenizer"]([text]).to(embedder["device"])
        with torch.no_grad():
            vector = embedder["model"].encode_text(tokens)[0]
            vector = vector / vector.norm()
        return vector.tolist()
    except Exception:  # noqa: BLE001
        return None


def cosine_similarity(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    norm_a = sum(x * x for x in a) ** 0.5
    norm_b = sum(x * x for x in b) ** 0.5
    if not norm_a or not norm_b:
        return 0.0
    return dot / (norm_a * norm_b)

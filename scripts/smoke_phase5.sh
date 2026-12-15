#!/usr/bin/env bash
# Phase 5 smoke test: photographs (spec §7) end to end against a real server.
#
# Boots the API with a throwaway archive, then verifies:
#   - EXIF extraction and the incremental media index (spec §7.1)
#   - date-based retrieval with a range (spec §7.3)
#   - text search and status reporting (spec §7.2, degraded mode)
#   - perceptual-hash similarity
#   - thumbnails and attachment serving, including external references
#   - Google Takeout import via zip upload and server path (spec §7.4)
#   - a full index rebuild (spec §11)
#
# Usage: scripts/smoke_phase5.sh [python-interpreter]  (default: python3)
set -euo pipefail

PYTHON="${1:-python3}"
PORT="${PORT:-8917}"
BASE="http://127.0.0.1:${PORT}"
ARCHIVE="$(mktemp -d /tmp/chronicle-phase5-XXXXXX)"
SERVER_PID=""

cleanup() {
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null || true
  rm -rf "$ARCHIVE"
}
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

# --- start the API ----------------------------------------------------------
export CHRONICLE_ARCHIVE="$ARCHIVE"
"$PYTHON" -m uvicorn chronicle.main:app --app-dir "$(dirname "$0")/../backend" \
  --port "$PORT" --log-level warning &
SERVER_PID=$!

for _ in $(seq 1 40); do
  curl -sf "$BASE/api/health" >/dev/null && break
  sleep 0.25
done
curl -sf "$BASE/api/health" >/dev/null || fail "API did not start"

# --- seed photographs (EXIF + near-duplicate + takeout zip) -----------------
"$PYTHON" - "$ARCHIVE" <<'PYEOF'
import io, json, sys, zipfile
from pathlib import Path
from PIL import Image

root = Path(sys.argv[1])
photos = root / "Attachments" / "Photos" / "2026"
photos.mkdir(parents=True, exist_ok=True)

def stripes(path, size=(96, 72)):
    image = Image.new("RGB", size)
    w, h = size
    for x in range(w):
        for y in range(h):
            bright = (x // 8) % 2 == 0
            image.putpixel((x, y), (230, 230, 230) if bright else (20, 20, 20))
    exif = Image.Exif()
    exif[271] = "SmokeCam"
    exif_ifd = exif.get_ifd(0x8769)
    exif_ifd[36867] = "2026:07:15 18:42:11"  # DateTimeOriginal
    image.save(path, "JPEG", exif=exif)

stripes(photos / "ramen.jpg")
stripes(photos / "ramen-copy.jpg")            # near-duplicate for similarity
stripes(photos / "japan.jpg", (80, 60))       # different shape, same pattern

note = root / "Daily" / "2026" / "07" / "2026-07-15.md"
note.parent.mkdir(parents=True, exist_ok=True)
note.write_text(
    "# Wednesday\n\nRamen with friends.\n\n"
    "![[Attachments/Photos/2026/ramen.jpg]]\n",
    encoding="utf-8",
)

# A miniature Google Takeout export with metadata.
taken = {
    "timestamp": "1499311200",
    "formatted": "2017-07-06T04:40:00.000Z",
}
buffer = io.BytesIO()
with zipfile.ZipFile(buffer, "w") as bundle:
    for name, color in (("IMG_5001.JPG", (90, 140, 60)), ("IMG_5002.JPG", (60, 90, 140))):
        image = Image.new("RGB", (48, 48), color)
        data = io.BytesIO()
        image.save(data, "JPEG")
        bundle.writestr(f"Google Photos/Trip/{name}", data.getvalue())
        bundle.writestr(
            f"Google Photos/Trip/{name}.json",
            json.dumps({"title": name, "photoTakenTime": taken}),
        )
Path(root / "takeout.zip").write_bytes(buffer.getvalue())
print("seeded")
PYEOF

get() { curl -sf "$BASE$1"; }
post() { curl -sf -X POST "$BASE$1" "${@:2}"; }

# --- 1. index + EXIF ---------------------------------------------------------
TOTAL=$(get "/api/photos" | "$PYTHON" -c "import json,sys; print(json.load(sys.stdin)['total'])")
[ "$TOTAL" = "3" ] || fail "expected 3 indexed photos, got $TOTAL"

TAKEN=$(get "/api/photo?path=Attachments%2FPhotos%2F2026%2Framen.jpg" \
  | "$PYTHON" -c "import json,sys; d=json.load(sys.stdin); print(d['takenAt'], d['takenSource'], d['make'])")
[ "$TAKEN" = "2026-07-15T18:42:11 exif SmokeCam" ] || fail "EXIF extraction: $TAKEN"

NOTES=$(get "/api/photo?path=Attachments%2FPhotos%2F2026%2Framen.jpg" \
  | "$PYTHON" -c "import json,sys; print(json.load(sys.stdin)['notes'][0]['path'])")
[ "$NOTES" = "Daily/2026/07/2026-07-15.md" ] || fail "linked notes: $NOTES"

# --- 2. date-based retrieval (spec §7.3) -------------------------------------
DAY=$(get "/api/photos?date_iso=2026-07-15&range=1" \
  | "$PYTHON" -c "import json,sys; print(json.load(sys.stdin)['total'])")
[ "$DAY" = "3" ] || fail "date retrieval ±1: $DAY"
DAY2=$(get "/api/photos?date_iso=2017-07-15&range=0" \
  | "$PYTHON" -c "import json,sys; print(json.load(sys.stdin)['total'])")
[ "$DAY2" = "0" ] || fail "date retrieval exact: $DAY2"

# --- 3. search + status + similarity -----------------------------------------
HIT=$(get "/api/photos/search?q=ramen" \
  | "$PYTHON" -c "import json,sys; d=json.load(sys.stdin); print(d['semantic'], d['results'][0]['filename'])")
[ "$HIT" = "False ramen.jpg" ] || fail "photo search: $HIT"

SEMANTIC=$(get "/api/photos/status" \
  | "$PYTHON" -c "import json,sys; print(json.load(sys.stdin)['embedder']['available'])")
[ "$SEMANTIC" = "False" ] || fail "embedder status should be unavailable: $SEMANTIC"

SIMILAR=$(get "/api/photos/similar?path=Attachments%2FPhotos%2F2026%2Framen.jpg&limit=5" \
  | "$PYTHON" -c "import json,sys; print(json.load(sys.stdin)[0]['filename'])")
[ "$SIMILAR" = "ramen-copy.jpg" ] || fail "similarity: $SIMILAR"

# --- 4. thumbnail + serving ----------------------------------------------------
THUMB=$(curl -sf -o /dev/null -w "%{http_code} %{content_type}" \
  "$BASE/api/photo/thumb?path=Attachments%2FPhotos%2F2026%2Framen.jpg&size=256")
case "$THUMB" in
  "200 image/"*) ;;
  *) fail "thumbnail: $THUMB" ;;
esac

# --- 5. takeout import via zip upload -----------------------------------------
IMPORT=$(curl -sf -X POST "$BASE/api/photos/import/takeout-upload" \
  -F "file=@$ARCHIVE/takeout.zip" \
  | "$PYTHON" -c "import json,sys; d=json.load(sys.stdin); print(d['imported'], d['skippedDuplicates'], d['photos'][0]['path'])")
[ "$IMPORT" = "2 0 Attachments/Photos/2017/IMG_5001.jpg" ] || fail "takeout upload: $IMPORT"

AGAIN=$(curl -sf -X POST "$BASE/api/photos/import/takeout-upload" \
  -F "file=@$ARCHIVE/takeout.zip" \
  | "$PYTHON" -c "import json,sys; print(json.load(sys.stdin)['skippedDuplicates'])")
[ "$AGAIN" = "2" ] || fail "takeout dedupe: $AGAIN"

# --- 6. takeout import by server path, referenced in place (spec §7.5) --------
EXTERNAL_DIR="$(mktemp -d /tmp/chronicle-phase5-ext-XXXXXX)"
"$PYTHON" - "$EXTERNAL_DIR" <<'PYEOF'
import sys
from pathlib import Path
from PIL import Image
Image.new("RGB", (40, 40), (10, 90, 160)).save(Path(sys.argv[1]) / "EXT_1.jpg", "JPEG")
PYEOF
REF=$(post "/api/photos/import/takeout" \
  -H "Content-Type: application/json" \
  -d "{\"source_path\": \"$EXTERNAL_DIR\", \"copy_files\": false}" \
  | "$PYTHON" -c "import json,sys; d=json.load(sys.stdin); print(d['external'], len(d['photos']))")
[ "$REF" = "True 1" ] || fail "reference import: $REF"

EXT_PATH=$(get "/api/photos?limit=1000" | "$PYTHON" -c "
import json, sys
photos = json.load(sys.stdin)['photos']
print(next(p['path'] for p in photos if p['external']))")
EXT_SERVE=$(curl -sf -o /dev/null -w "%{http_code}" \
  "$BASE/api/attachment?path=$("$PYTHON" -c "import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1]))" "$EXT_PATH")")
[ "$EXT_SERVE" = "200" ] || fail "external serving: $EXT_SERVE"

# --- 7. rebuild ----------------------------------------------------------------
REBUILT=$(post "/api/photos/rebuild" \
  | "$PYTHON" -c "import json,sys; d=json.load(sys.stdin); print(d['removed'] >= 0 and d['added'] == 5)")
[ "$REBUILT" = "True" ] || fail "rebuild"

FINAL=$(get "/api/photos/status" | "$PYTHON" -c "import json,sys; print(json.load(sys.stdin)['total'])")
[ "$FINAL" = "6" ] || fail "final total: $FINAL (expected 3 seeded + 2 takeout + 1 external)"

echo "PASS: phase 5 photograph smoke test"

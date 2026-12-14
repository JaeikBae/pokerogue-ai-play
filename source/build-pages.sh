#!/usr/bin/env bash
# Static build of PokeRogue + the AI overlay for GitHub Pages (agent always on, no login, no server).
#   scripts/build-pages.sh [out_dir] [--with-audio]
# - Logos marked NO-REUSE in the asset repo are replaced with plain fan-project logos; the intro video is dropped.
# - Background music is re-encoded to 64 kbps ABR MP3 (382 -> ~138 MB). Pass --no-audio to leave it out
#   (sound effects, cries and the heal/evolution jingles the game waits on always stay).
# - Source maps are removed. A NOTICE with attribution and source links is written.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$ROOT/runs/pages}"
WITH_AUDIO=1
[[ "${2:-}" == "--no-audio" || "${1:-}" == "--no-audio" ]] && WITH_AUDIO=0
[[ "$OUT" == "--no-audio" || "$OUT" == "--with-audio" ]] && OUT="$ROOT/runs/pages"

"$ROOT/scripts/patch-client.sh"
cd "$ROOT/pokerogue"
rm -rf dist
NO_BGM=1; [[ $WITH_AUDIO == 1 ]] && NO_BGM=0
VITE_PRAI_ALWAYS=1 VITE_PRAI_NO_BGM=$NO_BGM npx vite build --mode app
rm -rf "$OUT"
mkdir -p "$OUT"
cp -r dist/. "$OUT"/
find "$OUT" -name "*.map" -delete
rm -f "$OUT/images/intro_dark.mp4"
# A short black clip in place of the (not redistributable) intro video, so the game finds a file.
ffmpeg -loglevel error -y -f lavfi -i color=c=black:s=320x180:d=0.3 -c:v libx264 -pix_fmt yuv420p "$OUT/images/intro_dark.mp4" \
  || echo "ffmpeg missing: intro video left out" >&2
# The game fetches /manifest.json (cache-busting timestamps); an empty one avoids a 404.
echo '{"manifest":{}}' > "$OUT/manifest.json"
if [[ $WITH_AUDIO == 1 ]] && command -v ffmpeg >/dev/null; then
  # Background music is ~175 kbps stereo (382 MB, 4.9 h). Measured on the full set: CBR 80k 167 MB, ABR 64k 138 MB,
  # ABR 56k 123 MB, VBR -V7 213 MB. ABR 64k with LAME's best search (-compression_level 0) at 44.1 kHz is the
  # size/quality pick; MP3 stays because the game's fallback path (decodeAudioData) must work on every browser, iOS too.
  find "$OUT/audio/bgm" -name "*.mp3" -print0 | xargs -0 -P "$(nproc)" -I{} sh -c \
    'ffmpeg -loglevel error -y -i "$1" -map 0:a -map_metadata -1 -c:a libmp3lame -b:a 64k -abr 1 -compression_level 0 -ar 44100 "$1.tmp.mp3" && mv "$1.tmp.mp3" "$1"' _ {}
  echo "background music re-encoded: $(du -sh "$OUT/audio/bgm" | cut -f1)"
fi
if [[ $WITH_AUDIO == 0 ]]; then
  # Drop background music, but keep the short jingles the game waits on: PartyHealPhase (after waves
  # 10, 20, ...) only continues when bw/heal finishes playing, so without it the screen stays black.
  find "$OUT/audio/bgm" -type f ! -path "*/bw/heal.*" ! -path "*/bw/evolution.*" \
    ! -path "*/bw/evolution_fanfare.*" ! -path "*/bw/minor_fanfare.*" -delete
  find "$OUT/audio/bgm" -type d -empty -delete
fi
python3 "$ROOT/scripts/make_logos.py" "$OUT" "$OUT/fonts/pkmnems.ttf"
REF="$(git rev-parse HEAD)"
cat > "$OUT/NOTICE.txt" <<NOTICE
PokeRogue AI - unofficial, non-commercial fan project.

Game: PokeRogue by pagefaultgames and contributors (https://github.com/pagefaultgames/pokerogue),
commit $REF, licensed AGPL-3.0-only. Game assets from https://github.com/pagefaultgames/pokerogue-assets
under their stated licenses (mostly CC-BY-NC-SA-4.0). PokeRogue logos are not included.
AI overlay and training code: https://github.com/JaeikBae/pokerogue-ai (AGPL-3.0).
Pokemon and related names are trademarks of their respective owners. Not affiliated with or endorsed by them.
NOTICE
touch "$OUT/.nojekyll"
du -sh "$OUT"
echo "pages build ready in $OUT"

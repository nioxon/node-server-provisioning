#!/usr/bin/env bash
# ==============================================================================
# NIOX HLS Video Packager & Zero-Buffering Chunk Generator
# Production Edition: Slices MP4/MKV video files into keyframe-aligned HLS chunks
# with master .m3u8 playlist for passenger zero-buffering offline streaming.
# ==============================================================================
set -e
set -o pipefail

INPUT_FILE="$1"
OUTPUT_DIR="$2"
CHUNK_DURATION="${3:-4}" # Default 4 seconds per chunk

usage() {
  echo "Usage: niox-hls-packager <input_video.mp4|input_dir> <output_dir> [chunk_duration_sec]"
  echo "Example single file: niox-hls-packager /media/usb/movie.mp4 /opt/nioxon/media/hls/movies/101 4"
  echo "Example batch dir:   niox-hls-packager /media/usb/movies /opt/nioxon/media/hls/movies 4"
  exit 1
}

if [ -z "$INPUT_FILE" ] || [ -z "$OUTPUT_DIR" ]; then
  usage
fi

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "❌ Error: ffmpeg is not installed. Install with: sudo apt-get install -y ffmpeg"
  exit 1
fi

package_single_file() {
  local src="$1"
  local dest="$2"
  local duration="$3"

  echo "▶ Packaging video: $src"
  echo "  Destination: $dest"
  echo "  Chunk Duration: ${duration}s"

  mkdir -p "$dest"
  
  # Keyframe interval (GOP): 30fps * duration = GOP frames
  local gop=$(( duration * 30 ))

  ffmpeg -y -i "$src" \
    -c:v libx264 -preset veryfast -profile:v high -level 4.1 -crf 22 \
    -g "$gop" -keyint_min "$gop" -sc_threshold 0 \
    -c:a aac -b:a 128k -ar 44100 -ac 2 \
    -f hls \
    -hls_time "$duration" \
    -hls_playlist_type vod \
    -hls_flags independent_segments \
    -hls_segment_filename "$dest/chunk_%04d.ts" \
    "$dest/master.m3u8"

  chown -R www-data:www-data "$dest" 2>/dev/null || true
  chmod -R 775 "$dest" 2>/dev/null || true
  echo "✔ Successfully packaged: $dest/master.m3u8"
}

if [ -d "$INPUT_FILE" ]; then
  echo "📦 Batch processing directory: $INPUT_FILE"
  mkdir -p "$OUTPUT_DIR"
  shopt -s nullglob
  for video in "$INPUT_FILE"/*.mp4 "$INPUT_FILE"/*.mkv "$INPUT_FILE"/*.mov; do
    filename=$(basename -- "$video")
    slug="${filename%.*}"
    package_single_file "$video" "$OUTPUT_DIR/$slug" "$CHUNK_DURATION"
  done
elif [ -f "$INPUT_FILE" ]; then
  package_single_file "$INPUT_FILE" "$OUTPUT_DIR" "$CHUNK_DURATION"
else
  echo "❌ Error: Input file or directory does not exist: $INPUT_FILE"
  exit 1
fi

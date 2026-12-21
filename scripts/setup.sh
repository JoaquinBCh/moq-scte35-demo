#!/usr/bin/env bash
# Build everything the demo needs and generate its media. Safe to run again:
# each step is skipped when its output is already there.
#
#   scripts/setup.sh
set -euo pipefail
. "$(dirname "$0")/env.sh"

MOQX_VERSION="${MOQX_VERSION:-v0.4.0-rc3}"
TSDUCK_VERSION="${TSDUCK_VERSION:-3.46-5001}"
JOBS="${JOBS:-$(nproc)}"

step() { printf '\n== %s\n' "$*"; }

check_prereqs() {
	local missing=() c
	for c in git cmake ninja make cc c++ pkg-config curl unzip openssl node \
		pnpm "$SYS_FFMPEG" ffprobe; do
		command -v "$c" >/dev/null || missing+=("$c")
	done
	for c in libavformat libavcodec libavutil x264 openssl zlib; do
		pkg-config --exists "$c" || missing+=("$c (pkg-config)")
	done
	if ((${#missing[@]})); then
		echo "missing: ${missing[*]}" >&2
		echo "on Ubuntu or Debian:" >&2
		echo "  sudo apt install build-essential cmake ninja-build pkg-config git curl unzip \\" >&2
		echo "    libssl-dev libx264-dev zlib1g-dev ffmpeg libavformat-dev libavcodec-dev \\" >&2
		echo "    libavutil-dev fonts-dejavu-core" >&2
		echo "Node.js 20+ and pnpm: see Prerequisites in README.md" >&2
		exit 1
	fi
	if (($(node -p 'process.versions.node.split(".")[0]') < 20)); then
		echo "Node.js 20 or later is needed (found $(node --version))" >&2
		exit 1
	fi
	if [[ "$("$SYS_FFMPEG" -hide_banner -filters 2>/dev/null)" != *drawtext* ]]; then
		echo "$SYS_FFMPEG has no drawtext filter (needed for the ads)" >&2
		exit 1
	fi
}

deb_arch() {
	case "$(uname -m)" in
	x86_64) echo amd64 ;;
	aarch64 | arm64) echo arm64 ;;
	*) return 1 ;;
	esac
}

# TSDuck builds the TS of flows 2 and 3. Without tsp on the PATH, its .deb is
# unpacked into build/tsduck (no install, no sudo).
tsduck() {
	local distro arch tmp

	if command -v tsp >/dev/null || [[ -x "$TSDUCK/usr/bin/tsp" ]]; then
		return
	fi
	. /etc/os-release
	case "$ID${VERSION_ID%%.*}" in
	ubuntu24 | ubuntu26 | debian13) distro="$ID${VERSION_ID%%.*}" ;;
	*) distro="" ;;
	esac
	if [[ -z "$distro" ]] || ! arch="$(deb_arch)" || ! command -v dpkg-deb >/dev/null; then
		echo "install TSDuck (tsp on the PATH): https://tsduck.io/download/" >&2
		exit 1
	fi
	step "TSDuck $TSDUCK_VERSION (unpacked into build/tsduck)"
	tmp="$(mktemp -d)"
	curl -fsSL -o "$tmp/tsduck.deb" \
		"https://github.com/tsduck/tsduck/releases/download/v$TSDUCK_VERSION/tsduck_$TSDUCK_VERSION.${distro}_$arch.deb"
	dpkg-deb -x "$tmp/tsduck.deb" "$TSDUCK"
	rm -rf "$tmp"
	if ! LD_LIBRARY_PATH="$TSDUCK/usr/lib:$TSDUCK/usr/lib/tsduck" \
		"$TSDUCK/usr/bin/tsp" --version >/dev/null 2>&1; then
		rm -rf "$TSDUCK"
		echo "the unpacked TSDuck does not run here: install it instead," >&2
		echo "  https://tsduck.io/download/" >&2
		exit 1
	fi
}

submodules() {
	step "submodules"
	git -C "$ROOT" submodule update --init
}

picoquic_deps() {
	if [[ -f "$BUILD/picoquic-deps/picoquic_deps.env" ]]; then
		return
	fi
	step "picoquic and picotls (pinned by moq5)"
	MOQ_DEPS_DIR="$BUILD/picoquic-deps" \
		"$ROOT/deps/moq5/scripts/setup_picoquic_deps.sh" >/dev/null
}

libmoq() {
	if [[ -f "$MOQ_PREFIX/lib/pkgconfig/libmoq-service.pc" ]]; then
		return
	fi
	step "libmoq (moq5)"
	. "$BUILD/picoquic-deps/picoquic_deps.env"
	cmake -S "$ROOT/deps/moq5" -B "$BUILD/moq5" -G Ninja \
		-DCMAKE_BUILD_TYPE=RelWithDebInfo -DCMAKE_INSTALL_PREFIX="$MOQ_PREFIX" \
		-DBUILD_DEMO=OFF -DMOQ_BUILD_TESTS=OFF -DMOQ_BUILD_EXAMPLES=OFF \
		-DMOQ_BUILD_ADAPTER_PICOQUIC=ON -DMOQ_BUILD_ADAPTER_PICO_WT=ON \
		-DMOQ_BUILD_SERVICE=ON -DMOQ_BUILD_LOC=ON -DMOQ_BUILD_MSF=ON \
		-DMOQ_BUILD_CMAF=ON -DMOQ_BUILD_CMAF_PACKAGER=ON \
		-DMOQ_BUILD_CODEC_SIGNALING=ON -DMOQ_BUILD_MEDIA_OBJECT=ON \
		-DMOQ_BUILD_PACKAGE_EXPORTS=ON -DMOQ_BUILD_PICO_WT_MANAGED=ON \
		-DMOQ_BUILD_PQ_THREADED=ON \
		-DMOQ_PICOQUIC_SOURCE_DIR="$MOQ_PICOQUIC_SOURCE_DIR" \
		-DMOQ_PICOTLS_PREFIX="$MOQ_PICOTLS_PREFIX" \
		-DCMAKE_COMPILE_WARNING_AS_ERROR=OFF
	cmake --build "$BUILD/moq5" -j "$JOBS"
	cmake --install "$BUILD/moq5" >/dev/null
	# FFmpeg's configure and CMakeLists.txt look for libmoq-service.
	cp "$MOQ_PREFIX/lib/pkgconfig/libmoq5-service.pc" \
		"$MOQ_PREFIX/lib/pkgconfig/libmoq-service.pc"
}

ffmpeg_moq() {
	if [[ -x "$MOQ_FFMPEG" ]]; then
		return
	fi
	step "FFmpeg with the moq muxer"
	mkdir -p "$BUILD/ffmpeg"
	(
		cd "$BUILD/ffmpeg"
		PKG_CONFIG_PATH="$MOQ_PREFIX/lib/pkgconfig" \
			"$ROOT/deps/FFmpeg/configure" --disable-autodetect \
			--pkg-config-flags=--static --enable-gpl --enable-version3 \
			--enable-libx264 --enable-libmoq --enable-zlib \
			--disable-doc --disable-ffplay --disable-x86asm >/dev/null
		make -j "$JOBS" >/dev/null
	)
}

tools() {
	step "ssai-server, ad-origin and the probes"
	cmake -S "$ROOT" -B "$TOOLS" -DCMAKE_BUILD_TYPE=RelWithDebInfo \
		-DADS_MOQ_PREFIX="$MOQ_PREFIX" >/dev/null
	cmake --build "$TOOLS" -j "$JOBS"
}

moqx() {
	if [[ -x "$MOQX_BIN" ]]; then
		return
	fi
	local arch
	arch="$(deb_arch)" || { echo "no moqx release for $(uname -m)" >&2; exit 1; }
	step "moqx $MOQX_VERSION"
	mkdir -p "$BUILD/moqx"
	curl -fsSL "https://github.com/openmoq/moqx/releases/download/$MOQX_VERSION/moqx-linux-$arch.tar.gz" |
		tar xz -C "$BUILD/moqx"
	"$MOQX_BIN" --version
}

web() {
	if [[ -d "$ROOT/deps/moq-playa/examples/node_modules/vite" ]]; then
		return
	fi
	step "moq-playa (pnpm install)"
	(cd "$ROOT/deps/moq-playa" && pnpm install --frozen-lockfile)
}

media() {
	if [[ ! -s "$SOURCE_MP4" ]]; then
		step "Big Buck Bunny"
		mkdir -p "$(dirname "$SOURCE_MP4")"
		curl -fL "$SOURCE_URL" -o "$SOURCE_MP4.zip"
		unzip -o -j "$SOURCE_MP4.zip" -d "$(dirname "$SOURCE_MP4")"
		rm -f "$SOURCE_MP4.zip"
	fi
	"$ROOT/scripts/make-assets.sh"
	if [[ ! -s "$ASSETS/live-scte35.ts" ]]; then
		"$ROOT/scripts/make-ts.sh"
	fi
}

check_prereqs
submodules
picoquic_deps
libmoq
ffmpeg_moq
tools
moqx
web
"$ROOT/scripts/cert.sh"
tsduck
media
step "ready: scripts/demo.sh"

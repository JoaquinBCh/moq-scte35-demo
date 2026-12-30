# The whole demo in one image: relay, page, ad server, the SSAI/SGAI servers
# and the two origins. deploy.sh builds it; the media must already be in
# assets/ (scripts/setup.sh).
FROM ubuntu:24.04 AS build
# The last line of packages is what TSDuck links to.
RUN apt-get update && apt-get install -y --no-install-recommends \
	build-essential cmake ninja-build pkg-config git curl ca-certificates \
	python3 libssl-dev libx264-dev zlib1g-dev libavformat-dev \
	libavcodec-dev libavutil-dev \
	libusb-1.0-0 libpcsclite1 libsrt1.5-openssl librist4 \
	libedit2 libcurl4t64
WORKDIR /demo
COPY scripts/env.sh scripts/setup.sh scripts/
COPY deps/moq5 deps/moq5
RUN scripts/setup.sh picoquic_deps libmoq
RUN scripts/setup.sh moqx tsduck
COPY deps/FFmpeg deps/FFmpeg
RUN scripts/setup.sh ffmpeg_moq
COPY CMakeLists.txt ./
COPY common common
COPY libscte35 libscte35
COPY tools tools
RUN scripts/setup.sh tools

FROM node:22-bookworm-slim AS web
WORKDIR /demo
RUN npm install -g pnpm@10.32.1
COPY deps/moq-playa deps/moq-playa
RUN cd deps/moq-playa && pnpm install --frozen-lockfile
COPY scripts/env.sh scripts/web.sh scripts/
COPY web web
RUN scripts/web.sh build

FROM ubuntu:24.04
# FFmpeg's libraries for the tools, and what TSDuck links to.
RUN apt-get update && apt-get install -y --no-install-recommends \
	ca-certificates openssl ffmpeg libx264-164 libc-ares2 libgflags2.2 \
	libsodium23 libusb-1.0-0 libpcsclite1 libsrt1.5-openssl librist4 \
	libedit2 libcurl4t64 \
	&& rm -rf /var/lib/apt/lists/* \
	&& useradd --system --create-home demo
COPY --from=node:22-bookworm-slim /usr/local/bin/node /usr/local/bin/node
WORKDIR /demo
COPY --from=build /demo/build/moqx build/moqx
COPY --from=build /demo/build/tsduck build/tsduck
COPY --from=build /demo/build/ffmpeg/ffmpeg build/ffmpeg/
COPY --from=build /demo/build/tools/ssai-server /demo/build/tools/ad-origin build/tools/
COPY --from=web /demo/build/web build/web
COPY config config
COPY assets assets
COPY scripts scripts
COPY web/api.mjs web/serve.mjs web/beacons.mjs web/vendors.mjs web/
COPY deploy/start.sh deploy/
# Every program starts here, or the build stops.
RUN for f in build/ffmpeg/ffmpeg build/tools/* build/moqx/bin/moqx; do \
		! ldd "$f" | grep "not found" || exit 1; done \
	&& LD_LIBRARY_PATH=build/tsduck/usr/lib:build/tsduck/usr/lib/tsduck \
		build/tsduck/usr/bin/tsp --version && node --version \
	&& mkdir -p build/cert build/keys media logs \
	&& chown demo build build/cert build/keys media logs
ENTRYPOINT ["deploy/start.sh"]

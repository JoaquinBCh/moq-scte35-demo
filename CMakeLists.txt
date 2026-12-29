cmake_minimum_required(VERSION 3.16)
project(moq_scte35_demo C)

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)

add_subdirectory(libscte35)

# libmoq (deps/moq5), linked statically through pkg-config like FFmpeg does.
set(ADS_MOQ_PREFIX "${CMAKE_CURRENT_SOURCE_DIR}/build/prefix"
	CACHE PATH "libmoq install prefix searched first")
set(ENV{PKG_CONFIG_PATH} "${ADS_MOQ_PREFIX}/lib/pkgconfig:$ENV{PKG_CONFIG_PATH}")
find_package(PkgConfig REQUIRED)
pkg_check_modules(LIBMOQ REQUIRED libmoq5-service)

add_library(ads_common STATIC common/scte35_inband.c)
target_include_directories(ads_common PUBLIC common)
target_compile_options(ads_common PRIVATE -Wall -Wextra -Wpedantic)

function(ads_moq_executable name)
	add_executable(${name} ${ARGN})
	target_include_directories(${name} PRIVATE ${LIBMOQ_STATIC_INCLUDE_DIRS})
	target_link_libraries(${name} PRIVATE ads_common scte35
		${LIBMOQ_STATIC_LDFLAGS})
	target_compile_options(${name} PRIVATE -Wall -Wextra)
endfunction()

ads_moq_executable(moq-scte35-probe tools/moq_scte35_probe.c)

# SSAI server: reads the ads with the system libavformat (demux only).
pkg_check_modules(LIBAV REQUIRED libavformat libavcodec libavutil)
add_library(ads_ad_media STATIC common/ad_media.c)
target_include_directories(ads_ad_media PUBLIC common ${LIBAV_INCLUDE_DIRS})
target_link_libraries(ads_ad_media PUBLIC ${LIBAV_LDFLAGS})
target_compile_options(ads_ad_media PRIVATE -Wall -Wextra -Wpedantic)

# SGAI: the signed records of the ad-creative track.
pkg_check_modules(CRYPTO REQUIRED libcrypto)
add_library(ads_signal STATIC common/ad_signal.c common/record_sig.c)
target_include_directories(ads_signal PUBLIC common ${CRYPTO_INCLUDE_DIRS})
target_link_libraries(ads_signal PUBLIC ${CRYPTO_LDFLAGS})
target_compile_options(ads_signal PRIVATE -Wall -Wextra -Wpedantic)

ads_moq_executable(ssai-server tools/ssai_server.c)
target_link_libraries(ssai-server PRIVATE ads_ad_media ads_signal)

# SGAI: each ad as a live broadcast on its own namespace, played on schedule.
ads_moq_executable(ad-origin tools/ad_origin.c)
target_link_libraries(ad-origin PRIVATE ads_ad_media ads_signal)

# Flow 1 asset: copy an H.264 MP4 with a SCTE-35 SEI on each break start.
add_executable(sei-mark tools/sei_mark.c)
target_include_directories(sei-mark PRIVATE ${LIBAV_INCLUDE_DIRS})
target_link_libraries(sei-mark PRIVATE ads_common scte35 ${LIBAV_LDFLAGS})
target_compile_options(sei-mark PRIVATE -Wall -Wextra)

# What a relay gives a late subscriber of a VOD track (SUBSCRIBE from 0, FETCH).
ads_moq_executable(moq-vod-probe tools/moq_vod_probe.c)


cmake_minimum_required(VERSION 3.16)
project(libscte35 C)

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

add_library(scte35 STATIC src/scte35.c src/scte35_json.c)
target_include_directories(scte35 PUBLIC
	$<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>
	$<INSTALL_INTERFACE:include>)
target_compile_options(scte35 PRIVATE -Wall -Wextra -Wpedantic)

add_executable(scte35-cli tools/scte35_cli.c)
set_target_properties(scte35-cli PROPERTIES OUTPUT_NAME scte35)
target_link_libraries(scte35-cli PRIVATE scte35)
target_compile_options(scte35-cli PRIVATE -Wall -Wextra -Wpedantic)

enable_testing()
add_executable(test_scte35 tests/test_scte35.c)
target_link_libraries(test_scte35 PRIVATE scte35)
add_test(NAME test_scte35 COMMAND test_scte35)
add_test(NAME crosscheck_threefive
	COMMAND ${CMAKE_CURRENT_SOURCE_DIR}/tests/crosscheck.sh
		$<TARGET_FILE:scte35-cli>)
set_tests_properties(crosscheck_threefive PROPERTIES SKIP_RETURN_CODE 77)

install(TARGETS scte35 scte35-cli)
install(DIRECTORY include/ DESTINATION include)

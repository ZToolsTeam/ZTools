cmake_minimum_required(VERSION 3.24)
# 既可作为 ztools-win-helper 的子目录（ZTOOLS_WIN_HELPER_BUILD_TESTS=ON），也可独立 cmake -S tests 构建
project(ztools-win-helper-tests LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

add_executable(ztools-win-helper-click-counter-test mouse_click_counter_test.cpp)
target_include_directories(ztools-win-helper-click-counter-test PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/..)
if(MSVC)
  target_compile_options(ztools-win-helper-click-counter-test PRIVATE /W4 /WX /utf-8 /sdl /GS)
else()
  target_compile_options(ztools-win-helper-click-counter-test PRIVATE -Wall -Wextra -Werror)
endif()

enable_testing()
add_test(NAME win-helper-mouse-click-counter COMMAND ztools-win-helper-click-counter-test)
set_tests_properties(win-helper-mouse-click-counter PROPERTIES TIMEOUT 30)

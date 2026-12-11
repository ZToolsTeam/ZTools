cmake_minimum_required(VERSION 3.24)
project(ztools-win-helper LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
# 静态链接 MSVC 运行库（/MT），避免目标机器缺少 VC++ Redistributable 时启动失败
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

add_executable(ztools-win-helper
  main.cpp
  win_utf8.hpp
  audio_handler.hpp
  rm_query_handler.hpp
  hotkey_probe_handler.hpp
  ddc_handler.hpp
  selection_gesture_handler.hpp
  icon_handler.hpp
  window_target_handler.hpp
  screen_capture_handler.hpp
  mouse_click_counter.hpp
  mouse_track_handler.hpp
)

target_include_directories(ztools-win-helper PRIVATE
  ${CMAKE_CURRENT_SOURCE_DIR}
  ${CMAKE_CURRENT_SOURCE_DIR}/../shared
)

target_link_libraries(ztools-win-helper PRIVATE
  ole32
  oleaut32
  uuid
  propsys
  shell32
  gdi32
  windowscodecs
  rstrtmgr
  user32
  dwmapi
  dxva2
  d3d11
  dxgi
  mscms
  bcrypt
  wbemuuid
  advapi32
  psapi
  kernel32
)

if(MSVC)
  target_compile_options(ztools-win-helper PRIVATE
    /W4
    /utf-8
    /sdl
    /GS
    $<$<CONFIG:Release>:/O2 /GL /guard:cf /Gy>
  )
  set_target_properties(ztools-win-helper PROPERTIES
    LINK_FLAGS_RELEASE "/LTCG /OPT:REF /OPT:ICF /DYNAMICBASE /NXCOMPAT /guard:cf /DEBUG:NONE"
  )
endif()

# 可选单测（默认关闭，不影响正式构建）：cmake -DZTOOLS_WIN_HELPER_BUILD_TESTS=ON
option(ZTOOLS_WIN_HELPER_BUILD_TESTS "Build ztools-win-helper unit tests" OFF)
if(ZTOOLS_WIN_HELPER_BUILD_TESTS)
  enable_testing()
  add_subdirectory(tests)
endif()

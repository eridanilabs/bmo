cmake_minimum_required(VERSION 3.16)
project(bmo_face_preview C CXX)

# Uses the firmware's own LVGL (fetched into managed_components by the first firmware build) and
# the firmware's face code, so the preview draws exactly what the device draws.
set(FW_MAIN "${CMAKE_CURRENT_SOURCE_DIR}/../../xiaozhi-esp32/main")
set(LVGL_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../xiaozhi-esp32/managed_components/lvgl__lvgl"
    CACHE PATH "LVGL source tree")
if(NOT EXISTS "${LVGL_DIR}/lvgl.h")
  message(FATAL_ERROR "LVGL not found at ${LVGL_DIR}: build the firmware once (firmware/scripts/build.sh) or set -DLVGL_DIR")
endif()

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

file(GLOB_RECURSE LVGL_SOURCES CONFIGURE_DEPENDS "${LVGL_DIR}/src/*.c")
add_library(lvgl_host STATIC ${LVGL_SOURCES})
target_include_directories(lvgl_host PUBLIC "${LVGL_DIR}" "${CMAKE_CURRENT_SOURCE_DIR}")
target_compile_definitions(lvgl_host PUBLIC LV_CONF_INCLUDE_SIMPLE)
target_link_libraries(lvgl_host PUBLIC m)

add_executable(face-preview main.cc "${FW_MAIN}/display/bmo/bmo_face.cc"
                            "${FW_MAIN}/display/bmo/bmo_motion.cc")
target_include_directories(face-preview PRIVATE "${FW_MAIN}/display/bmo")
target_compile_options(face-preview PRIVATE -Wall -Wextra)
target_link_libraries(face-preview PRIVATE lvgl_host)

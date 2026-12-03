// Renders the BMO face states (firmware/xiaozhi-esp32/main/display/bmo/bmo_face.cc) with LVGL on
// the host and writes PNGs, so the drawing can be checked against docs/face/*.svg without the board.
#include <lvgl.h>

#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "bmo_face.h"

namespace {

constexpr int kSize = 480;

uint32_t Crc32(const uint8_t* data, size_t len, uint32_t crc = 0) {
    crc = ~crc;
    for (size_t i = 0; i < len; i++) {
        crc ^= data[i];
        for (int k = 0; k < 8; k++) crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1)));
    }
    return ~crc;
}

void Put32(std::vector<uint8_t>& out, uint32_t v) {
    for (int s = 24; s >= 0; s -= 8) out.push_back(static_cast<uint8_t>(v >> s));
}

void Chunk(std::vector<uint8_t>& png, const char* type, const std::vector<uint8_t>& data) {
    Put32(png, static_cast<uint32_t>(data.size()));
    std::vector<uint8_t> body(type, type + 4);
    body.insert(body.end(), data.begin(), data.end());
    png.insert(png.end(), body.begin(), body.end());
    Put32(png, Crc32(body.data(), body.size()));
}

// RGB rows -> PNG with stored (uncompressed) deflate blocks; no zlib needed.
bool WritePng(const char* path, const std::vector<uint8_t>& rgb, int w, int h) {
    std::vector<uint8_t> raw;
    for (int y = 0; y < h; y++) {
        raw.push_back(0);  // filter: none
        raw.insert(raw.end(), rgb.begin() + y * w * 3, rgb.begin() + (y + 1) * w * 3);
    }
    std::vector<uint8_t> z = {0x78, 0x01};
    for (size_t pos = 0; pos < raw.size();) {
        size_t n = std::min<size_t>(65535, raw.size() - pos);
        z.push_back(pos + n == raw.size() ? 1 : 0);
        z.push_back(n & 0xFF);
        z.push_back(n >> 8);
        z.push_back(~n & 0xFF);
        z.push_back((~n >> 8) & 0xFF);
        z.insert(z.end(), raw.begin() + pos, raw.begin() + pos + n);
        pos += n;
    }
    uint32_t a = 1, b = 0;
    for (uint8_t c : raw) {
        a = (a + c) % 65521;
        b = (b + a) % 65521;
    }
    Put32(z, (b << 16) | a);

    std::vector<uint8_t> png = {0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n'};
    std::vector<uint8_t> ihdr;
    Put32(ihdr, w);
    Put32(ihdr, h);
    ihdr.insert(ihdr.end(), {8, 2, 0, 0, 0});  // 8-bit RGB
    Chunk(png, "IHDR", ihdr);
    Chunk(png, "IDAT", z);
    Chunk(png, "IEND", {});
    FILE* f = std::fopen(path, "wb");
    if (f == nullptr) return false;
    bool ok = std::fwrite(png.data(), 1, png.size(), f) == png.size();
    return std::fclose(f) == 0 && ok;
}

void FlushCb(lv_display_t* disp, const lv_area_t*, uint8_t*) { lv_display_flush_ready(disp); }

uint32_t Tick() { return 0; }

bmo::FaceRenderer renderer;
bmo::Face face;

void DrawCb(lv_event_t* e) {
    lv_area_t area;
    lv_obj_get_coords(lv_event_get_target_obj(e), &area);
    renderer.Draw(lv_event_get_layer(e), area, face);
}

std::vector<uint8_t> ToRgb(const std::vector<uint16_t>& fb) {
    std::vector<uint8_t> rgb(fb.size() * 3);
    for (size_t i = 0; i < fb.size(); i++) {
        uint16_t p = fb[i];
        uint8_t r = (p >> 11) & 0x1F, g = (p >> 5) & 0x3F, b = p & 0x1F;
        rgb[i * 3] = static_cast<uint8_t>((r << 3) | (r >> 2));
        rgb[i * 3 + 1] = static_cast<uint8_t>((g << 2) | (g >> 4));
        rgb[i * 3 + 2] = static_cast<uint8_t>((b << 3) | (b >> 2));
    }
    return rgb;
}

}  // namespace

int main(int argc, char** argv) {
    if (argc < 2) {
        std::fprintf(stderr,
                     "usage: %s <out-dir> [state...]\n"
                     "Writes <out-dir>/<state>.png for each state (default: all) and sheet.png.\n",
                     argv[0]);
        return 2;
    }
    const std::string out = argv[1];
    std::vector<std::string> names;
    for (int i = 2; i < argc; i++) names.push_back(argv[i]);
    if (names.empty()) {
        for (size_t i = 0; i < bmo::kPresetCount; i++) names.push_back(bmo::kPresetNames[i]);
    }

    lv_init();
    lv_tick_set_cb(Tick);
    lv_display_t* disp = lv_display_create(kSize, kSize);
    lv_display_set_color_format(disp, LV_COLOR_FORMAT_RGB565);
    static std::vector<uint16_t> fb(kSize * kSize);
    lv_display_set_buffers(disp, fb.data(), nullptr, fb.size() * sizeof(uint16_t),
                           LV_DISPLAY_RENDER_MODE_DIRECT);
    lv_display_set_flush_cb(disp, FlushCb);

    lv_obj_t* scr = lv_screen_active();
    lv_obj_set_style_bg_color(scr, lv_color_hex(bmo::kScreenColor), 0);
    lv_obj_t* obj = lv_obj_create(scr);
    lv_obj_remove_style_all(obj);
    lv_obj_set_size(obj, kSize, kSize);
    lv_obj_add_event_cb(obj, DrawCb, LV_EVENT_DRAW_MAIN, nullptr);

    // Contact sheet: half-size tiles, four per row, in the order rendered.
    constexpr int kTile = kSize / 2, kPad = 8, kCols = 4;
    const int rows = (static_cast<int>(names.size()) + kCols - 1) / kCols;
    const int sw = kCols * (kTile + kPad) + kPad, sh = rows * (kTile + kPad) + kPad;
    std::vector<uint8_t> sheet(static_cast<size_t>(sw) * sh * 3, 0xFF);

    for (size_t n = 0; n < names.size(); n++) {
        if (!bmo::FindPreset(names[n].c_str(), &face)) {
            std::fprintf(stderr, "unknown state: %s\n", names[n].c_str());
            return 2;
        }
        lv_obj_invalidate(obj);
        lv_refr_now(disp);
        const std::vector<uint8_t> rgb = ToRgb(fb);
        const std::string path = out + "/" + names[n] + ".png";
        if (!WritePng(path.c_str(), rgb, kSize, kSize)) {
            std::perror(path.c_str());
            return 1;
        }
        const int tx = kPad + static_cast<int>(n % kCols) * (kTile + kPad);
        const int ty = kPad + static_cast<int>(n / kCols) * (kTile + kPad);
        for (int y = 0; y < kTile; y++) {
            for (int x = 0; x < kTile; x++) {
                for (int c = 0; c < 3; c++) {
                    int sum = 0;
                    for (int k = 0; k < 4; k++) {
                        sum += rgb[((2 * y + k / 2) * kSize + 2 * x + k % 2) * 3 + c];
                    }
                    sheet[((ty + y) * sw + tx + x) * 3 + c] = static_cast<uint8_t>(sum / 4);
                }
            }
        }
        std::printf("wrote %s\n", path.c_str());
    }
    const std::string sheet_path = out + "/sheet.png";
    if (!WritePng(sheet_path.c_str(), sheet, sw, sh)) {
        std::perror(sheet_path.c_str());
        return 1;
    }
    std::printf("wrote %s\n", sheet_path.c_str());
    return 0;
}

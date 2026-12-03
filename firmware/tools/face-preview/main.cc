// Renders the BMO face states (firmware/xiaozhi-esp32/main/display/bmo/bmo_face.cc) with LVGL on
// the host and writes PNGs, so the drawing can be checked against docs/face/*.svg without the board.
// With --motion it runs a state's motion (bmo_motion.cc) and checks its timing.
#include <lvgl.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "bmo_face.h"
#include "bmo_motion.h"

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

lv_display_t* disp;
lv_obj_t* face_obj;
bmo::StatusChip chip;
bmo::SubtitleBand band;
std::vector<uint16_t> fb(kSize * kSize);

void SetupLvgl() {
    lv_init();
    lv_tick_set_cb(Tick);
    disp = lv_display_create(kSize, kSize);
    lv_display_set_color_format(disp, LV_COLOR_FORMAT_RGB565);
    lv_display_set_buffers(disp, fb.data(), nullptr, fb.size() * sizeof(uint16_t),
                           LV_DISPLAY_RENDER_MODE_DIRECT);
    lv_display_set_flush_cb(disp, FlushCb);

    lv_obj_t* scr = lv_screen_active();
    lv_obj_set_style_bg_color(scr, lv_color_hex(bmo::kScreenColor), 0);
    lv_obj_set_style_text_font(scr, &lv_font_montserrat_30, 0);  // the board's is Noto Sans 30
    face_obj = lv_obj_create(scr);
    lv_obj_remove_style_all(face_obj);
    lv_obj_set_size(face_obj, kSize, kSize);
    lv_obj_add_event_cb(face_obj, DrawCb, LV_EVENT_DRAW_MAIN, nullptr);
    chip.Create(scr);
    band.Create(scr);
}

std::vector<uint8_t> Render(const bmo::Face& f) {
    face = f;
    lv_obj_invalidate(face_obj);
    lv_refr_now(disp);
    return ToRgb(fb);
}

// Contact sheet: half-size tiles, four per row, in the order added.
class Sheet {
public:
    explicit Sheet(size_t tiles, int cols = 4) : cols_(cols) {
        const int rows = (static_cast<int>(tiles) + cols - 1) / cols;
        w_ = cols * (kTile + kPad) + kPad;
        h_ = rows * (kTile + kPad) + kPad;
        rgb_.assign(static_cast<size_t>(w_) * h_ * 3, 0xFF);
    }

    void Add(const std::vector<uint8_t>& rgb) {
        const int tx = kPad + (n_ % cols_) * (kTile + kPad);
        const int ty = kPad + (n_ / cols_) * (kTile + kPad);
        n_++;
        for (int y = 0; y < kTile; y++) {
            for (int x = 0; x < kTile; x++) {
                for (int c = 0; c < 3; c++) {
                    int sum = 0;
                    for (int k = 0; k < 4; k++) {
                        sum += rgb[((2 * y + k / 2) * kSize + 2 * x + k % 2) * 3 + c];
                    }
                    rgb_[((ty + y) * w_ + tx + x) * 3 + c] = static_cast<uint8_t>(sum / 4);
                }
            }
        }
    }

    bool Write(const std::string& path) const {
        if (!WritePng(path.c_str(), rgb_, w_, h_)) {
            std::perror(path.c_str());
            return false;
        }
        std::printf("wrote %s\n", path.c_str());
        return true;
    }

private:
    static constexpr int kTile = kSize / 2, kPad = 8;
    int cols_;
    int w_ = 0, h_ = 0, n_ = 0;
    std::vector<uint8_t> rgb_;
};

// A state on the command line: a preset name, or "<name>+talk" for its talking face (BmoDisplay's
// face while the device speaks).
struct State {
    std::string name;
    bool talking = false;
    bmo::Face face;
    bmo::MotionOptions options;
};

bool Resolve(const std::string& spec, State* state) {
    static const std::string kTalk = "+talk";
    state->talking = spec.size() > kTalk.size() &&
                     spec.compare(spec.size() - kTalk.size(), kTalk.size(), kTalk) == 0;
    state->name = state->talking ? spec.substr(0, spec.size() - kTalk.size()) : spec;
    if (!bmo::FindPreset(state->name.c_str(), &state->face)) {
        std::fprintf(stderr, "unknown state: %s\n", spec.c_str());
        return false;
    }
    state->options = bmo::MotionFor(state->name.c_str());
    if (state->talking &&
        !bmo::TalkingFace(state->name.c_str(), &state->face, &state->options)) {
        state->talking = false;
    }
    return true;
}

int RenderStates(const std::string& out, std::vector<std::string> names) {
    if (names.empty()) {
        for (size_t i = 0; i < bmo::kPresetCount; i++) names.push_back(bmo::kPresetNames[i]);
    }
    Sheet sheet(names.size());
    for (const std::string& name : names) {
        State state;
        if (!Resolve(name, &state)) {
            return 2;
        }
        if (state.talking) {
            state.face.open = 0.7f;  // mid-word, like the speaking mockup
        }
        const std::vector<uint8_t> rgb = Render(state.face);
        const std::string path = out + "/" + name + ".png";
        if (!WritePng(path.c_str(), rgb, kSize, kSize)) {
            std::perror(path.c_str());
            return 1;
        }
        sheet.Add(rgb);
        std::printf("wrote %s\n", path.c_str());
    }
    return sheet.Write(out + "/sheet.png") ? 0 : 1;
}

// A made-up mic level for listening: quiet, then 2 s of syllables, then quiet.
float SpeechLevel(uint32_t t) {
    if (t < 400 || t >= 2400) return 0;
    const float syllable = std::fabs(std::sin(3.14159265f * t / 260));
    return 0.25f + 0.65f * syllable * (t % 1000 < 700 ? 1.0f : 0.4f);
}

// A made-up playback level in dBFS for talking: two sentences of syllables with a pause between.
float PlaybackDb(uint32_t t) {
    if (t < 300 || (t >= 1900 && t < 2300) || t >= 3900) return bmo::FaceMotion::kLipFloorDb - 50;
    const float syllable = std::fabs(std::sin(3.14159265f * t / 170));
    return -46 + 34 * syllable * (t % 800 < 560 ? 1.0f : 0.55f);
}

// Runs a state's motion the way BmoDisplay does (a 33 ms timer, redrawing only on change) and
// reports what it did, with filmstrips of the start and of the first blink and glance. `heard`
// plays the heard nod over thinking at 300 ms; `listening` follows SpeechLevel; `starting` wakes
// up; `<from>:<to>` changes state at 600 ms, the way BmoDisplay does; `+talk` states follow
// PlaybackDb.
int RenderMotion(const std::string& out, const std::string& state, int seconds, uint32_t seed) {
    constexpr uint32_t kFrameMs = 33;
    constexpr uint32_t kSwitchAt = 600;
    const bool heard = state == "heard";
    const bool starting = state == "starting";
    const size_t colon = state.find(':');
    const std::string first = heard ? "thinking" : starting ? "neutral" : state.substr(0, colon);
    const std::string second = colon == std::string::npos ? first : state.substr(colon + 1);
    State from, to;
    if (!Resolve(first, &from) || !Resolve(second, &to)) {
        return 2;
    }
    bmo::Face base = from.face;
    bmo::FaceMotion motion(seed);
    motion.SetOptions(from.options, 0);
    if (heard) motion.StartHeard(300);
    if (starting) motion.StartWake(0);

    std::string file = state;
    std::replace(file.begin(), file.end(), ':', '-');
    const std::string csv_path = out + "/" + file + ".csv";
    FILE* csv = std::fopen(csv_path.c_str(), "w");
    if (csv == nullptr) {
        std::perror(csv_path.c_str());
        return 1;
    }
    std::fprintf(csv, "t_ms,lid,look_x,look_y,offset_x,offset_y,dots,level,mark_dy,mark_angle,open,"
                      "playback_db,changed\n");

    std::vector<bmo::Face> frames;
    std::vector<uint32_t> times;
    bmo::Face shown;
    size_t redraws = 0;
    for (uint32_t t = 0; t <= static_cast<uint32_t>(seconds) * 1000; t += kFrameMs) {
        if (second != first && t >= kSwitchAt && t < kSwitchAt + kFrameMs) {
            motion.StartTransition(shown, t,
                                   bmo::TransitionLength(from.name.c_str(), from.talking,
                                                         to.name.c_str(), to.talking));
            base = to.face;
            motion.SetOptions(to.options, t);
        }
        bmo::Face f = base;
        motion.SetInputLevel(SpeechLevel(t));
        motion.SetOutputLevel(PlaybackDb(t));
        motion.Apply(t, &f);
        const bool changed = !(f == shown) || t == 0;
        if (changed) redraws++;
        shown = f;
        frames.push_back(f);
        times.push_back(t);
        std::fprintf(csv, "%u,%.3f,%.2f,%.2f,%.1f,%.1f,%.2f,%.2f,%.0f,%.0f,%.3f,%.1f,%d\n", t,
                     f.left.lid, f.look_x, f.look_y, f.offset_x, f.offset_y, f.dots, f.level,
                     f.mark_dy, f.mark_angle, f.open, PlaybackDb(t), changed ? 1 : 0);
    }
    std::fclose(csv);
    std::printf("wrote %s\n", csv_path.c_str());

    // Spans of frames where the lids are down (blinks) or the eyes are off-centre (glances).
    struct Span {
        size_t first, last;
    };
    auto spans = [&](auto active) {
        std::vector<Span> found;
        for (size_t i = 0; i < frames.size(); i++) {
            if (!active(frames[i])) continue;
            if (!found.empty() && found.back().last + 1 == i) {
                found.back().last = i;
            } else {
                found.push_back({i, i});
            }
        }
        return found;
    };
    const auto blinks = spans([&](const bmo::Face& f) { return f.left.lid > base.left.lid; });
    // From the change of state, 400 ms of it.
    std::vector<Span> transitions;
    if (second != first && frames.size() > (kSwitchAt + 400) / kFrameMs) {
        transitions.push_back({kSwitchAt / kFrameMs + 1, (kSwitchAt + 400) / kFrameMs});
    }
    // Only states that glance; the dart moves the eyes all the time.
    const bool glancing = to.options.glance;
    const auto glances = spans([&](const bmo::Face& f) {
        return glancing && (f.look_x != base.look_x || f.look_y != base.look_y);
    });
    size_t doubles = 0;
    for (size_t i = 1; i < blinks.size(); i++) {
        if (times[blinks[i].first] - times[blinks[i - 1].last] < 300) doubles++;
    }
    std::printf("%d s at %u ms/frame: %zu blinks (%zu doubles), %zu glances, %zu of %zu frames "
                "redrawn (%.0f%%)\n",
                seconds, kFrameMs, blinks.size(), doubles, glances.size(), redraws, frames.size(),
                100.0 * redraws / frames.size());

    // One frame either side, every frame for a blink, every third for a glance or the start.
    auto strip = [&](const char* name, const std::vector<Span>& found, size_t step) {
        if (found.empty()) return true;
        const size_t first = found[0].first > 0 ? found[0].first - 1 : 0;
        const size_t last = std::min(found[0].last + 1, frames.size() - 1);
        if (last <= first) return true;
        std::vector<size_t> picks;
        for (size_t i = first; i < last; i += step) picks.push_back(i);
        picks.push_back(last);
        Sheet sheet(picks.size(), 6);
        std::printf("%s: frames at", name);
        for (size_t i : picks) {
            sheet.Add(Render(frames[i]));
            std::printf(" %u", times[i]);
        }
        std::printf(" ms\n");
        return sheet.Write(out + "/" + name + ".png");
    };
    const std::vector<Span> start = {{0, std::min<size_t>(1400 / kFrameMs, frames.size() - 1)}};
    if (!strip("start", start, 3) || !strip("blink", blinks, 1) || !strip("glance", glances, 3) ||
        !strip("transition", transitions, 1)) {
        return 1;
    }
    return 0;
}

}  // namespace

int main(int argc, char** argv) {
    const bool motion = argc >= 2 && std::strcmp(argv[1], "--motion") == 0;
    if (argc < 2 || (motion && argc < 3)) {
        std::fprintf(stderr,
                     "usage: %s <out-dir> [--status <text> | --alert <text>]\n"
                     "          [--subtitle <text> | --transcript <text>] [--setup] [state...]\n"
                     "       %s --motion <out-dir> [state=neutral] [seconds=30] [seed=1]\n"
                     "Writes <out-dir>/<state>.png for each state (default: all) and sheet.png, with\n"
                     "the status chip if given (--alert: red) and the subtitle band (--transcript:\n"
                     "dimmed; --setup: the Wi-Fi setup layout, small face over a tall band); or,\n"
                     "with --motion, runs the state's\n"
                     "motion and writes <state>.csv and filmstrips: start.png, blink.png,\n"
                     "glance.png.\n"
                     "listening gets a made-up mic level; heard nods over thinking at 300 ms;\n"
                     "starting wakes up; <from>:<to> changes state at 600 ms (transition.png).\n"
                     "<state>+talk is the state's talking face (device speaking), its mouth\n"
                     "following a made-up playback level.\n",
                     argv[0], argv[0]);
        return 2;
    }
    SetupLvgl();
    if (motion) {
        const std::string state = argc > 3 ? argv[3] : "neutral";
        const int seconds = argc > 4 ? std::atoi(argv[4]) : 30;
        const uint32_t seed = argc > 5 ? static_cast<uint32_t>(std::strtoul(argv[5], nullptr, 10)) : 1;
        return RenderMotion(argv[2], state, seconds > 0 ? seconds : 30, seed);
    }
    std::vector<std::string> names;
    for (int i = 2; i < argc; i++) {
        if (std::strcmp(argv[i], "--status") == 0 && i + 1 < argc) {
            chip.Show(argv[++i]);
        } else if (std::strcmp(argv[i], "--alert") == 0 && i + 1 < argc) {
            chip.Show(argv[++i], true);
        } else if (std::strcmp(argv[i], "--subtitle") == 0 && i + 1 < argc) {
            band.Show(argv[++i]);
        } else if (std::strcmp(argv[i], "--transcript") == 0 && i + 1 < argc) {
            band.Show(argv[++i], true);
        } else if (std::strcmp(argv[i], "--setup") == 0) {
            renderer.SetSetupLayout(true);
            band.SetTall(true);
        } else {
            names.push_back(argv[i]);
        }
    }
    return RenderStates(argv[1], names);
}

# Hardware and reference projects

## The device

| | |
|---|---|
| Marketing name | ESP32-S3 Smart 86 Box Development Board |
| Waveshare model | **ESP32-S3-Touch-LCD-4B** |
| Purchased from | Amazon.ca, ASIN `B0FL7DVW44` |
| Vendor page | https://www.waveshare.com/esp32-s3-touch-lcd-4b.htm |
| Wiki | https://www.waveshare.com/wiki/ESP32-S3-Touch-LCD-4B (also https://docs.waveshare.com/ESP32-S3-Touch-LCD-4B) |

### Key specs

| Component | Part | Relevance to this project |
|---|---|---|
| MCU | ESP32-S3R8, dual-core Xtensa LX7 @ 240 MHz | Runs firmware, LVGL, Opus codec, wake word (ESP-SR) |
| Memory | 8 MB PSRAM, 16 MB flash | Framebuffers for 480×480 RGB panel; firmware + assets |
| Wireless | 2.4 GHz Wi-Fi 802.11 b/g/n, BLE 5 | WebSocket link to the host bridge |
| Display | 4" 480×480 IPS, **ST7701** driver, 16-bit RGB parallel interface | BMO face |
| Touch | **GT911** capacitive (I2C), 5-point | Push-to-talk / interrupt |
| Audio codec (out) | **ES8311** | Drives speaker |
| Audio ADC (in) | **ES7210**, onboard **dual microphones**, echo-cancellation reference | Voice input; lets us interrupt BMO while it is talking (barge-in) |
| Speaker | **MX1.25 2-pin header, 8 Ω 2 W** | A speaker is fitted on our unit (confirmed in #14) |
| IO expander | TCA9554PWR (I2C) | Used for LCD SPI init lines (CS/SCL/SDA) |
| Power | AXP2101 PMIC, PH2.0 Li-ion battery header | Can run untethered |
| Other | QMI8658 6-axis IMU, PCF85063 RTC | Optional fun later (e.g. shake to wake) |
| USB | Two Type-C: USB-to-UART, and ESP32-S3 native USB | Flashing / serial console |

### Pinout (from xiaozhi-esp32 board config)

Source: `main/boards/waveshare/esp32-s3-touch-lcd-4b/config.h` in xiaozhi-esp32.

| Function | GPIO |
|---|---|
| I2S MCLK / WS / BCLK | 5 / 7 / 16 |
| I2S DIN (mic) / DOUT (speaker) | 15 / 6 |
| Codec I2C SDA / SCL (shared bus: ES8311, ES7210, TCA9554, touch) | 47 / 48 |
| Speaker PA enable | not connected |
| BOOT button | 0 (side button). The PWR side button is read through TCA9554 pin 4 and is also the AXP2101 PWRON power key. |
| LCD VSYNC / HSYNC / DE / PCLK | 3 / 46 / 17 / 9 |
| LCD DATA0–15 | 40, 41, 42, 2, 1, 21, 8, 18, 45, 38, 39, 10, 11, 12, 13, 14 |
| LCD init SPI (CS / SCL / SDA) | TCA9554 pins 0 / 2 / 1 |
| Backlight | 4 (inverted) |

Audio sample rate in that config: 24 kHz in and out, with `AUDIO_INPUT_REFERENCE = true` (AEC reference channel).

### On this host

- The board enumerates as `303a:1001 Espressif USB JTAG/serial debug unit` → `/dev/ttyACM0`
  (connected via the ESP32-S3 native USB port).
- `/dev/ttyACM0` is owned by group `dialout`. Add the user to that group (`sudo usermod -aG dialout $USER`,
  then log out and back in) to flash without sudo.
- Node.js is provided by mise (`mise exec -- node ...`).

### Hardware smoke test (#14)

Tested 2026-12-01 on stock xiaozhi v2.6.0, built for `waveshare/esp32-s3-touch-lcd-4b` with en-US. A person
handled the device while serial logs were captured with `firmware/scripts/bootlog.py`. Touch and mic levels
came from a temporary diagnostic build (not committed); the stock firmware was reflashed afterwards.

| Feature | Result | Evidence |
|---|---|---|
| Speaker | ✅ **A speaker is fitted.** The setup prompt played clearly at the default volume (70). | Owner heard it; codec output was enabled at 24 kHz |
| Display | ✅ Upright, not mirrored, colours correct. White Wi-Fi setup screen with the config URL and a centre icon. | Owner's visual check |
| Touch (GT911) | ✅ Works across the whole panel, and the axes match the display (no swap or mirror needed). | Logged taps: top-left (0, 33), top-right (478, 23), bottom-left (16, 479), bottom-right (478, 463), centre (255, 244). Swipes tracked. |
| Microphones (ES7210) | ✅ Clean signal, but the level is low at the default 30 dB gain. | Mic ch0 RMS: silence 10–12 (about −70 dBFS); loud speech 224–478 (about −40 dBFS), peak 4456 |
| AEC reference | ✅ The reference channel (ch1) carries the speaker output and is about 0 while silent. | ch1 RMS 0–1 while recording, high during the prompt |
| Mic → speaker loopback | ✅ The owner heard their own voice played back, but quietly because the capture level is low. | Stock audio test: `wifi_configuring → audio_testing` |
| BOOT button (side) | ✅ In Wi-Fi setup mode, a click toggles the stock audio test (record, then play back). | State transitions in the log |
| PWR button (side) | ✅ Short press: the stock firmware tries to switch to a Waveshare "factory" partition, which isn't present, so nothing happens. Long press: no action. | `Factory partition not found` in the log |
| PMIC, PSRAM, flash | ✅ AXP2101 initialised; 8 MB octal PSRAM; 16 MB flash | Boot log |

Notes:
- The stock setup UI has no touch controls. Touch only reaches LVGL, which is why tapping it does nothing.
- The low mic level and the playback volume are tracked in [#77](https://github.com/eridanilabs/bmo/issues/77).
  No hardware gaps were found.
- The factory flash image was backed up before the first flash (see `firmware/README.md`).

## Reference project: xiaozhi-esp32

| | |
|---|---|
| Repo | https://github.com/78/xiaozhi-esp32 |
| License | **MIT** (forking and modifying is fine; keep the copyright notice) |
| What it is | Open-source ESP32 voice-assistant ("AI chatbot") firmware, ESP-IDF based, ~34k stars |
| Board support | **Supports this exact board:** `main/boards/waveshare/esp32-s3-touch-lcd-4b/` (select in `menuconfig` → *Xiaozhi Assistant → Board Type → Waveshare ESP32-S3-Touch-LCD-4B*). Build config enables on-device AEC (`CONFIG_USE_DEVICE_AEC=y`). |

### What we can reuse

- **Board bring-up:** ST7701 RGB panel, GT911 touch, ES8311 and ES7210 codecs, TCA9554 expander, backlight.
- **Audio pipeline:** I2S capture and playback, acoustic echo cancellation, VAD, Opus encode and decode.
- **Wake word and push-to-talk:** ESP-SR WakeNet integration; button and touch handling.
- **Networking:** Wi-Fi provisioning, WebSocket (or MQTT+UDP) transport, reconnect logic.
- **UI hooks:** the display already reacts to server-sent `emotion` values and shows subtitles. We replace
  the visuals with a BMO face.
- **MCP on device:** the device exposes its own tools (volume, brightness, etc.) over MCP. These can be
  surfaced to Copilot as tools.

### Relevant protocol docs in that repo

- `docs/websocket.md`: WebSocket handshake (`hello`), JSON message types, binary Opus audio frames.
- `docs/ota.md`: the OTA/config endpoint the device calls at boot. Its response tells the device which
  WebSocket URL and token to use. **Our bridge must implement this endpoint (or we hard-code it)**
  to point the device at our own server.
- `docs/mcp-protocol.md`, `docs/mcp-usage.md`: device-side MCP tools.
- `docs/custom-board.md`: how to add or modify a board definition (useful for our BMO display variant).

See [protocol-mapping.md](protocol-mapping.md) for how that protocol maps onto Copilot and BMO's face.

### Other useful references

- Waveshare ESP-IDF and Arduino demos for this board (from the wiki): display, touch, audio, RTC samples.
- Community server implementations of the xiaozhi protocol (for example `xinnan-tech/xiaozhi-esp32-server`,
  Python) are useful for comparing message handling while writing our own bridge.
- GitHub Copilot SDK (`github/copilot-sdk`): drives the Copilot CLI agent runtime from Node/TS, Python,
  Go, or .NET, with streaming events, custom tools, and permission callbacks.

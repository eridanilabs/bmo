# BMO face design

The face the 480×480 screen shows instead of the stock xiaozhi emoji UI (#6). This spec drives the
firmware work in #47–#59: the `BmoDisplay` class, the renderer, the state animations, lip-sync,
subtitles and touch.

![All face states](face/sheet.svg)

The mockups in [`docs/face/`](face/) are drawn by [`face/mockups.py`](face/mockups.py) from the
numbers in this spec. If you change a number here, change it there too and run
`python3 docs/face/mockups.py`. Each mockup is one frame of a state; the animations are described
below.

## Originality

BMO and Adventure Time belong to Cartoon Network / Warner Bros. (see the README). The face here is
*inspired by* the character's simple screen face: a pale green screen, two dark eyes and a line
mouth. Everything is drawn from plain shapes (ellipses, arcs, lines, rounded rectangles) whose sizes
and colours are our own, not traced or sampled from the show. There are no image files, logos or
show frames in this repo. The firmware draws the same shapes at run time.

## Palette

| Name     | Colour    | Use                                                    |
| -------- | --------- | ------------------------------------------------------ |
| `SCREEN` | `#9FE2BF` | Background. Also eyelids and catch-lights (cut-outs)   |
| `INK`    | `#1D2B28` | Eyes, brows, mouth outline, overlays, status chip      |
| `MOUTH`  | `#24564A` | Inside of an open mouth                                |
| `TONGUE` | `#5FB38C` | Tongue                                                 |
| `CHEEK`  | `#F4A3A3` | Blush (60 % opacity) for happy and loving              |
| `TEAR`   | `#5AA9E6` | Tear (crying)                                          |
| `BAND`   | `#86CFAE` | Subtitle band                                          |
| `ALERT`  | `#C8463D` | Status chip for errors; its text is white              |

The panel is 16-bit (RGB565), so expect small shifts. Check the colours on the device (#49) and
adjust them here.

## Geometry

Pixels on the 480×480 panel, origin top-left. The face sits a little above centre to leave room for
subtitles.

| Element         | Position and size                                                                          |
| --------------- | ------------------------------------------------------------------------------------------ |
| Safe margin     | 24 px on every side; nothing important outside it (the 86 box bezel overlaps the panel edge) |
| Eyes            | Centres (165, 190) and (315, 190). Neutral: filled ellipse 34 × 46                         |
| Brows           | Hidden unless a state needs them. Line 40 px, stroke 8, 48 px above the eye centre          |
| Mouth           | Centre (240, 270). Neutral: smile arc 96 wide, sagitta 12, stroke 9, round caps              |
| Overlay         | Thinking dots at y 332 (26 px apart, r 7); mic level bars at y 336; "?" and "z" at top right of the face (≈ 370, 90–140) |
| Status chip     | Top centre from y 24, pill, one line, width fits the text (max 432, then "..."). On the board it uses the board's 30 px text font, so it's 40 px tall |
| Subtitle band   | x 24–456, bottom at y 456, radius 18, up to two lines of text, centred. Grows upward to fit: about y 360–456 for two lines in the board's 30 px font (the mockups have 24 px text in y 380–456) |
| Cheeks          | Ellipses 44 × 24 centred 97 px either side of centre, y 242                                |

The face is drawn in one group so a whole-face offset (nod, bob) moves eyes, brows, mouth and
overlay together. The chip and subtitle band don't move.

## Face parameters

The renderer draws the face from one struct; states are just values for it, and transitions
animate between values. This is the model `mockups.py` uses.

| Parameter              | Range / values                                    | Notes                                                             |
| ---------------------- | ------------------------------------------------- | ----------------------------------------------------------------- |
| `eye.shape` (per eye)  | `oval`, `wide`, `happy`, `line`, `x`               | `wide` adds a 10 px `SCREEN` catch-light; `happy` is an upturned arc |
| `eye.w`, `eye.h`       | px (neutral 34 × 46, wide 40 × 58)                |                                                                   |
| `eye.lid`              | 0 open … 1 closed                                  | A `SCREEN` block lowered over the eye from the top                |
| `eye.tilt`             | degrees                                           | Rotates the lid: + droops the outer corner (sad), − the inner (angry) |
| `look`                 | (x, y) px, about ±24 × ±16                         | Moves both eyes (and brows) together                              |
| `brow` (per side)      | hidden, or `dy` px and `angle` (+ raises the outer end) |                                                         |
| `mouth.shape`          | `smile`, `frown`, `open`, `grin`, `o`, `wavy`, `tongue` |                                                         |
| `mouth.w`              | px (neutral 96)                                   |                                                                   |
| `mouth.curve`          | −1 … 1                                            | `smile`/`frown`: sagitta = 26 × curve px (neutral 0.45)            |
| `mouth.open`           | 0 … 1                                             | `open`, `grin`, `o`: how open. Lip-sync drives this               |
| `mouth.dx`             | px                                                | Moves the mouth sideways (thinking, questioning)                  |
| `offset`               | (x, y) px                                         | Whole face: nod, bob                                              |
| `cheeks`               | on/off                                            |                                                                   |
| `overlay`              | none, `dots`, `level`, `question`, `zzz`, `tear`, `sparkle` | Animated decorations                                    |
| `dots`                 | 0 … 2                                             | Which thinking dot is raised; between two, both partly (the wave) |
| `level`                | 0 … 1                                             | Height of the listening bars (0: all 6 px; 1: the full 10–34 shape) |
| `mark_dy`, `mark_angle` | px, degrees                                      | The "?" bob (down) and lean (right), around its middle             |
| `squash`, `mouth_squash` | 0 … 1                                           | Height scale of an eye or the mouth around its centre line, for changes of shape |

Mouth shapes:

- `smile` / `frown`: a stroked quadratic curve through both corners whose control point sits 2 × the
  sagitta below (smile) or above (frown) the corners, so the middle dips by the sagitta. A curve
  near 0 is a flat line.
- `open` (speaking): a filled `MOUTH` pill with an `INK` outline (stroke 6). Height
  10 + 52 × open, width w × (0.86 + 0.14 × open). Above open 0.35, a `TONGUE` ellipse sits in the
  bottom of the pill. Below open 0.08 the mouth is drawn as the state's closed shape instead.
- `grin` (happy, laughing): the lower half of an ellipse, w wide and 18 + 40 × open deep, filled
  `MOUTH`, outlined, with a tongue ellipse.
- `o` (listening, surprised, sleepy): a small filled ellipse, radius 10 + 14 × open.
- `wavy` (questioning, crying, error): a stroked sine line, 2 periods across w, amplitude 5.
- `tongue` (silly, delicious): a grin with a tongue sticking out of the right half.

## How the face picks a state

The face is built in layers, each fed by something the firmware already knows:

| Layer         | Source                                                                               |
| ------------- | ------------------------------------------------------------------------------------ |
| Eyes, brows, closed mouth | The current **emotion** (`SetEmotion`), from the bridge's `llm` message or the firmware's own calls |
| Mouth when talking | The **playback level** (#56) while the device state is *speaking* and audio is playing |
| Overlay       | The **device state** (listening → level bars, connecting → dots) and the emotion (thinking → dots, confused → "?", sleepy → z) |
| Status chip   | The bridge's `status` on `llm` messages, and alert status. Hidden when there's no status |
| Subtitle band | `SetChatMessage`: the user's transcript (`stt`), the sentence being spoken and the firmware's messages (alerts, setup, upgrades) |
| Transient     | **Heard**: the user's transcript arriving (`SetChatMessage("user", …)`) plays once over whatever is showing |

When several things apply, the higher row wins:

1. **Alert or fatal error** (`Alert()`, device state *fatal error*): error face, red chip.
2. **Questioning** (emotion `confused`): stays until the emotion changes, even while the question is
   still being spoken (the mouth still lip-syncs).
3. **Speaking**: eyes from the emotion (so `thinking` keeps its look during a spoken preamble),
   mouth from the level.
4. **Emotion** set by the bridge (`thinking`, `happy`, `sad`, …).
5. **Device state**: listening, connecting, starting, Wi-Fi setup, upgrading, idle.

The firmware resets the emotion to `neutral` when it enters idle, connecting or listening, so a
stale emotion doesn't outlive its turn.

`BmoDisplay` reads the device state with `Application::GetInstance().GetDeviceState()` from its
animation timer rather than parsing `SetStatus` strings, which are translated.

## States

Times are milliseconds. "Ease" is ease-in-out. Unless a state says otherwise, a change of state
animates every numeric parameter over 180 ms (ease). A change of eye or mouth *shape* happens at the
midpoint of a quick squash: the old shape shrinks to 4 px high in 90 ms, swaps, and grows back in
90 ms, so it looks like a blink.

| State | Triggered by | Eyes | Mouth | Overlay and motion |
| ----- | ------------ | ---- | ----- | ------------------ |
| **Idle** ([neutral](face/neutral.svg)) | Device idle, emotion `neutral` | Oval 34 × 46 | Smile, curve 0.45 | Blink every 2.5–6 s (random): close 70, hold 40, open 110; 15 % chance of a double blink. Glance every 7–14 s: `look` to a random point within ±20 × ±10 over 250, hold 0.8–1.6 s, back over 300. Optional bob: `offset.y` ±2 px, 4.5 s sine (drop it if it costs too much, see Performance) |
| **Listening** ([listening](face/listening.svg)) | Device listening | Wide 40 × 58, catch-light | `o`, open 0.1 | Eyes widen over 150. Five level bars (10 px wide, 18 px apart) under the mouth, heights 6–34 from the mic level, 50 ms attack, 150 ms release. Without a mic level, the bars pulse slowly (1.2 s). Blinks continue |
| **Heard** ([heard](face/heard.svg)) | The user's transcript arrives | `happy` arcs | Smile, curve 0.8 | Plays once, 450 total: nod down 10 px over 120, back over 200; eyes back to the underlying state over 130. Then whatever state applies (usually thinking) |
| **Thinking** ([thinking](face/thinking.svg)) | Emotion `thinking` | Oval, `look` up-right (14, −14), darting: every 700 ms jump `look.x` between −18 and +18 (160 ease), occasional blink | Flat (curve 0.05), 52 wide, `dx` +16 | Three dots under the mouth: each in turn rises 6 px and goes from 45 % to 100 % opacity, 300 per step, 1.2 s cycle. Status chip shows the bridge's status ("Running command") |
| **Speaking** ([speaking](face/speaking.svg)) | Device speaking and audio playing | From the emotion (`happy`: oval eyes, no change; `thinking`: thinking eyes, no dots) | `open`, driven by the level (see Lip-sync) | Blinks continue. Subtitle band shows the current sentence |
| **Questioning** ([questioning](face/questioning.svg)) | Emotion `confused` (the bridge's permission question, with status "Yes or no?") | Left oval; right bigger, 38 × 56 | `wavy`, 52 wide, `dx` +10 | Left brow low and flat (dy −40, −6°); right brow raised (dy −62, +14°). "?" bobs ±6 px on a 1.2 s sine and tilts ±8°. Status chip "Yes or no?" |
| **Happy** ([happy](face/happy.svg)) | Emotion `happy`, `laughing`, `funny`, `relaxed`, `confident` (when not speaking) | `happy` arcs | `grin`, open 0.4 | Cheeks. `laughing`: the face bounces 6 px, 4 times at 160 per bounce |
| **Sad** ([sad](face/sad.svg)) | Emotion `sad`; bridge alerts ("Speech-to-text isn't available") | Oval 34 × 42, lid 0.15, tilt +18°, `look` (0, 8) | Frown, curve −0.55, 80 wide | Slow: transitions 300. Red status chip, message in the subtitle band. Held until the state changes |
| **Crying** ([crying](face/crying.svg)) | Emotion `crying` | As sad | `wavy`, 64 wide | A tear drops from the left eye every 1.5 s, falls 40 px and fades over 900 |
| **Error** ([error](face/error.svg)) | `Alert()` with `cancel`, `cloud_off`, `warning`; device state *fatal error* | `x` | `wavy`, 60 wide | Red chip with the alert status, alert message in the subtitle band. Shake once on entry: `offset.x` ±8 px, 3 times at 60 |
| **Sleepy** ([sleepy](face/sleepy.svg)) | Emotion `sleepy` (power save) | `line` | `o`, open 0 | "z"s drift up 30 px and fade, one every 1.2 s. No blinks or glances. The board already dims the backlight |
| **Surprised** ([surprised](face/surprised.svg)) | Emotion `surprised`, `shocked` | Wide | `o`, open 1.0 | Pop on entry: scale 1.0 → 1.08 → 1.0 over 220 (`shocked`: plus a shake) |
| **Angry** ([angry](face/angry.svg)) | Emotion `angry` | Oval 34 × 40, lid 0.1, tilt −20° | Frown, curve −0.3, 70 wide | Brows dy −36, +22°. One small shake on entry |
| **Winking** ([winking](face/winking.svg)) | Emotion `winking` | Left oval, right `happy` | Smile, curve 0.7 | Sparkle at the top right, scales 0 → 1 → 0 over 600 |
| **Silly** ([silly](face/silly.svg)) | Emotion `silly`, `delicious` | Left 42 × 58, right 26 × 34 | `tongue` | Eyes swap sizes every 1.5 s (`silly`) |
| **Loving** ([loving](face/loving.svg)) | Emotion `loving`, `kissy` | `happy` arcs | Smile, curve 0.7 (`kissy`: `o`, `dx` +12) | Cheeks, sparkle |
| **Embarrassed** | Emotion `embarrassed` | Oval, `look` (−16, 10) | `wavy`, 44 wide | Cheeks pulse 40 → 80 % opacity over 1 s |
| **Cool** | Emotion `cool` | `line`, lid half closed | Smile, curve 0.3, `dx` +12 (smirk) | — |
| **Starting** | Device starting | Closed (`lid` 1) → open | Smile | Wake-up: eyes open over 400 after 300, then one blink |
| **Connecting** | Device connecting, activating | Oval, `look` sweeping ±20 x over 1.6 s | Flat | Dots as in thinking |
| **Wi-Fi setup** | Device Wi-Fi configuring; `Alert` `gear` | Neutral, face scaled to 60 % and moved up to y 120 | Smile | The setup text (SSID, URL) in the subtitle band, which grows to fill y 250–456 |
| **Upgrading** | Device upgrading; `Alert` `download`, `cloud_download` | Thinking eyes | Flat | Dots. Progress text in the subtitle band |

## Emotion mapping

Every emotion name the firmware can receive (`EMOTIONS` in `bridge/src/protocol.ts`, the list the
stock UI understands) and the icon names the firmware passes to `Alert()` and `SetEmotion()`. Names
not in this table show the idle face; nothing is ever blank.

| Name | Sent by | Face state |
| ---- | ------- | ---------- |
| `neutral` | Firmware (idle, listening, connecting) | Idle (or the device-state face) |
| `thinking` | Bridge, while Copilot works (with `status`) | Thinking |
| `happy` | Bridge, when a reply sentence plays | Happy; while speaking, idle eyes with the lip-sync mouth |
| `confused` | Bridge, permission question (status "Yes or no?") | Questioning |
| `sad` | Bridge alerts | Sad |
| `laughing`, `funny` | — | Happy (`laughing` bounces) |
| `relaxed`, `confident` | — | Happy, eyes half closed (lid 0.3) |
| `crying` | — | Crying |
| `angry` | — | Angry |
| `loving`, `kissy` | — | Loving |
| `embarrassed` | — | Embarrassed |
| `surprised`, `shocked` | — | Surprised |
| `winking` | — | Winking |
| `cool` | — | Cool |
| `delicious`, `silly` | — | Silly |
| `sleepy` | Firmware (power save) | Sleepy |
| `robot_2` | Firmware, after activation | Idle |
| `warning`, `cancel`, `cloud_off` | Firmware `Alert()` (errors) | Error |
| `link` | Firmware `Alert()` (activation code) | Idle face, scaled as in Wi-Fi setup, code in the subtitle band |
| `gear` | Firmware `Alert()` (Wi-Fi config) | Wi-Fi setup |
| `download`, `cloud_download` | Firmware `Alert()` (OTA, assets) | Upgrading |

The bridge uses five of these today (`neutral` via the firmware, `thinking`, `happy`, `confused`,
`sad`); the rest are there so nothing breaks if a prompt or a future feature sends them.

In the firmware this table is `bmo::PresetFor` (#54): a preset's own name, else an alias (`confused`
→ questioning, `laughing`/`funny`/`relaxed`/`confident` → happy, `shocked` → surprised, `kissy` →
loving, `delicious` → silly, `warning`/`cancel`/`cloud_off` → error, `download`/`cloud_download` →
thinking, which is the upgrading face without its subtitle), else idle. `gear` and `link` show the
idle face in the Wi-Fi setup layout (#58). Still to come: half-closed eyes for
`relaxed`/`confident`, the bounce for `laughing` and the shake for `shocked`, and the embarrassed
and cool presets, so those show the nearest preset for now.

## Lip-sync

The mouth follows what BMO is actually saying (#55):

1. The audio service writes each decoded frame (60 ms) to the codec in 20 ms pieces and publishes
   each piece's RMS in dBFS (`AudioService::GetOutputLevel()`, −100 when nothing is playing) just
   before writing it, 50 times a second (#56). The level published is the piece the speaker is
   playing: the codec's DMA buffers hold 60 ms (6 × 240 frames at 24 kHz) ahead of it, so it's the
   piece three back. After each stretch of playback the log shows `Playback level: N pieces, M
   voiced, mean X dBFS, peak Y dBFS` (voiced: above −60 dBFS), for tuning step 2.
2. The renderer maps it to `mouth.open` (#57): `open = clamp((dBFS + 50) / 35, 0, 1)`, so −50 dBFS
   and below is closed and −15 dBFS is fully open. Smoothing: 40 ms attack, 120 ms release, so
   syllables show and the mouth doesn't flicker.
3. When playback stops, the mouth goes back to the state's closed shape over 150 ms.

Tune the two dBFS numbers on the board with real Piper speech (#57 records the values used).

How it's built (#57): while the device state is *speaking*, `BmoDisplay` shows the state's talking
face, `bmo::TalkingFace` in `bmo_motion.cc`. It has the `speaking` preset's pill mouth, its `open`
set by the motion's `lipsync` option from `SetOutputLevel` (read from the audio service on every
33 ms animation tick, rounded to 1/26: 2 px of mouth height). Neutral and happy talk with the idle
eyes; every other state keeps its eyes, brows and overlay, except thinking's dots; error doesn't
talk. Starting or stopping talking is a change of state, so it blends (180 ms in, 150 ms back out;
300 ms around sad). The numbers are `kLip*` in `bmo_motion.h`. Not yet tuned on the board: the
starting values above stand (#57 is waiting on that).

## Subtitles and status

- The subtitle band shows the user's transcript (in `INK` at 70 % opacity) until the reply starts,
  then the sentence being spoken. Up to two lines, word-wrapped, ellipsis on overflow (Piper speaks
  one sentence at a time, so it fits). Empty in idle, apart from alerts and the start-up hint (#58).
- How it's built (#58): `bmo::SubtitleBand` (`bmo_face.cc`, shared with the preview) is an
  `lv_label` in `BAND` with `INK` text, 432 px wide with its bottom at y 456, as tall as the wrapped
  text up to two lines; longer text ends in "..." (LVGL's dots mode). The board's text font is
  Noto Sans 30, not the mockups' 24 px, so two lines reach up to about y 360, still clear of the
  open mouth and the thinking dots (y 340). `BmoDisplay` hides the stock bottom bar and sends every
  `SetChatMessage` to the band: `user` (the transcript, at 70 % opacity), `assistant` (the sentence
  being spoken) and `system` (an alert's message, upgrade progress, the setup text); empty text
  clears it, as do `ClearChatMessages` and `RemoveChatMessage` with the same text. Going idle
  clears it (the firmware's idle handler calls `ClearChatMessages`), except while an alert is up, so
  its message stays; the start-up wake word hint then shows for 5 s. The band also
  clears when the device starts listening, so BMO's last sentence doesn't linger. The firmware's
  version line at start-up (a `system` message while starting, with no alert chip) is dropped, so
  the wake-up face has the screen to itself. An asset pack's `hide_subtitle` hides the band.
- Wi-Fi setup and activation (#58): while the emotion is `gear` or `link`, `FaceRenderer` draws the
  idle face at 60 % with its middle (y 230, between the eyes and the mouth) at y 120, strokes thinner
  to match, and the band fills y 250–456 with the text in the middle (as many lines as fit). The
  change of layout is immediate; any other emotion ends it. LVGL breaks lines at "." too, so the
  setup URL may wrap inside it.
- The status chip shows the bridge's `status` (`{"type":"llm","emotion":"thinking","status":"Finding files"}`)
  and alert status. It's hidden when the emotion changes without a status.
- Alerts (#54): `Application::Alert` sets the status, the emotion and then
  `SetStatusChip(status, alert=true)` under one display lock. `BmoDisplay` paints the chip red with
  white text when the face is error, sad or crying (errors and the bridge's alerts) and in ink for
  other alerts (activation, upgrades). The message goes to the subtitle band. The chip stays until the emotion changes: `DismissAlert` and the idle handler set
  `neutral`, except that idle keeps a network error showing.
- How it's wired (#53): the fork's `llm` handler in `application.cc` passes `status` to
  `Display::SetStatusChip` (a BMO addition, empty in the stock displays) right after
  `SetEmotion`, holding the display lock so no frame shows the face without its caption.
  `BmoDisplay::SetEmotion` clears the chip, so the firmware's own `neutral` (idle, listening)
  clears it too. While the chip shows, the stock status text under it is hidden. "…" becomes
  "..." because the board's font has no ellipsis.

## Rendering approach

- One full-screen `lv_obj` for the face whose draw callback (`LV_EVENT_DRAW_MAIN`) draws the
  current parameters. LVGL 9 has no native ellipse or curve primitive without the ThorVG vector
  backend, so `bmo::FaceRenderer` rasterises each shape itself: polygons (ellipses, pills, lids,
  curves flattened to points) are filled into an anti-aliased A8 mask covering only the shape's
  bounding box, strokes use the distance to the polyline (round caps and joins), and each mask is
  blended with `lv_draw_image` and a recolour. This matches `docs/face/mockups.py` almost
  pixel-for-pixel. No image assets, fonts or ThorVG dependency; the "?" and "z" overlays are
  strokes too. Mask buffers are pooled and reused between frames.
- Labels for the chip and subtitle band are normal `lv_label`s on top, in the board's text font
  (Noto Sans 30; the preview uses Montserrat 30).
- One `lv_timer` at 33 ms (30 fps) advances the animations and calls `lv_obj_invalidate_area` only
  for the eye, mouth and overlay bounding boxes that changed, so most frames redraw well under 10 %
  of the screen.

## Performance budget

- 30 fps target for eyes and mouth; LVGL's refresh period should be ≤ 33 ms.
- Keep the busiest frames (lip-sync plus thinking dots plus blink) under about 40 % of one core
  (#50 records the measured CPU and PSRAM use).
- Animations must not touch the audio task. The level is read from a shared atomic; drawing happens
  in the LVGL task only.
- If the panel tears or the frame rate drops, drop the idle bob first, then the catch-lights.
- Stock `RgbLcdDisplay` limits: the esp_lvgl_port tick is `timer_period_ms = 50`, so LVGL time
  (and every animation) advances in 50 ms steps, about 20 fps at best. The port also uses
  `full_refresh` + `direct_mode` + `avoid_tearing`, so each frame redraws the whole 480 × 480
  screen.
- What `BmoDisplay` does about it (#50):
  - It sets LVGL's clock to the microsecond timer (`lv_tick_set_cb`), so time has 1 ms steps
    without changing the port.
  - A 33 ms LVGL timer works out the face (the state's preset plus its motion) and invalidates it
    only when something changed. The bob moves in whole pixels for the same reason. In the host
    preview the idle face redraws about 16 % of frames: blinks, glances and the bob's pixel steps.
  - Once a minute it logs `render: <fps>, avg/max ms; free internal, PSRAM` at INFO, timed from
    LVGL's render-start and render-ready events. Those are the numbers to record on the device.
  - The idle motion is `bmo_motion.cc`, independent of ESP-IDF so the host preview runs the same
    code (`face-preview --idle`, see [firmware/README.md](../firmware/README.md)). Neutral (and
    unknown names) blink, glance and bob; sleepy does nothing; every other state only blinks, which
    shows only on oval and wide eyes.
  - State changes (#51): `bmo::Blend` takes the face last shown to the new state's face (with its
    motion running) over 180 ms, or 300 ms into or out of sad. Numbers ease; a different eye or
    mouth shape squashes to 10 % height by the middle, swaps and grows back; the overlay, cheeks and
    brows that appear or go switch at the middle. A glance or bob cut short eases back the same way.
    Preview: `face-preview --motion <out> thinking:happy` (`transition.png`).
  - Device-state faces (#51): a fatal error shows error whatever the emotion; while the emotion is
    `neutral`, listening shows listening, connecting and activating show connecting (idle eyes, flat
    mouth, thinking dots, eyes sweeping ±20 px over 1.6 s; no mockup, so it isn't in the contact
    sheet), and upgrading shows thinking. At start-up (`SetupUI`) the eyes stay shut for 300 ms, open
    over 400 ms and blink once. Wi-Fi setup and the activation code have their own layout (#58,
    below).
  - Talking (#57) redraws on most frames while there's speech (66 % for neutral, 80 % with
    thinking's dart, in the preview), and is still between sentences.
  - Thinking (#53) blinks, darts and waves its dots, so it redraws every frame (30 fps of full
    480 × 480 frames). The `render:` log during a long Copilot turn shows whether that fits.
  - Listening (#52): the audio service stores the RMS of each processed mic frame in an atomic,
    mapped from −55 dBFS (0) to −15 dBFS (1). That range is a first guess to tune on the device.
    The animation timer smooths it (50 ms attack, 150 ms release), never lets it drop below a slow
    1.2 s pulse (so the bars still move with no mic level), and rounds it to 1/28 so silence
    doesn't redraw every frame. The level is 0 whenever voice processing is off.
  - `BmoDisplay` polls the device state on each frame. For now it only uses it to show the
    listening face while the device listens and the emotion is `neutral`; the other device states
    are #51.
  - Heard (#52) starts in `SetChatMessage("user", …)` with a non-empty transcript. For 450 ms it
    puts the heard eyes, brows and mouth over the current state and nods the face down 10 px and back.
    Over its last 130 ms it blends back to whatever is showing (#51).
  - Questioning (#54): the "?" bobs ±6 px and leans ±8° a quarter of a cycle later (1.2 s), in
    whole pixels and degrees, so nearly every frame redraws while BMO waits for a yes or no. Error
    shakes once as it starts (0 → +8 → −8 → +8 → 0 px, 60 ms per swing, about 6 frames) and then
    stays still; X eyes don't blink.

## Firmware hooks needed

| Hook | Issue |
| ---- | ----- |
| `BmoDisplay` subclass of `RgbLcdDisplay`, selected by `CONFIG_BMO_FACE` | #47 |
| `SetEmotion` → face state; unknown names → idle | #47, #51 |
| `SetChatMessage("user", …)` → heard animation and transcript; `"assistant"` and `"system"` → subtitle band; `ClearChatMessages`, `RemoveChatMessage`, `SetHideSubtitle` | #52, #58 |
| Bridge `status` from `llm` messages → status chip | #53 |
| Device state polled from the animation timer | #51 |
| Playback level from the audio service | #56 |
| Mic level for the listening bars (optional; falls back to a pulse) | #52 |
| Tap to talk and tap to interrupt (the board's GT911 touch): `BmoDisplay::OnTap`, on the touch input device's `LV_EVENT_SHORT_CLICKED`, calls `ToggleChatState` when idle, listening or speaking | #59 |

## Review checklist

- [ ] Palette and proportions look right on the real panel (owner)
- [ ] Every firmware emotion and alert icon has a face (table above)
- [ ] Questioning reads as "I'm asking you something" from across a desk
- [ ] Speaking and thinking are distinguishable at a glance

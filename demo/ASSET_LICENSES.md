# Asset licenses and provenance

Source code is licensed under Apache-2.0. Assets listed here use their own terms and are not relicensed merely because they are stored beside the code.

## Coding Lights logo and application icons

The public source intentionally includes the existing Coding Lights branding so a downloaded source snapshot, an unmodified build, and a later unmodified official application package can display the same logo and application icons.

| Field | Value |
|---|---|
| Covered public files | `codinglights-logo.png` and the 17-file application icon family under `apps/desktop/src-tauri/icons/` |
| Author and copyright | Copyright 2026 xiaoxiao |
| License | Limited Coding Lights Brand Assets License; see [`LICENSES/CODING-LIGHTS-BRAND-ASSETS.md`](LICENSES/CODING-LIGHTS-BRAND-ASSETS.md) |
| Logo size | 1,063,078 bytes |
| Logo SHA-256 | `6a4ad8947fa367e7c5cdd19817c1290ccfe1e5b0b6dcb746b1bf9d33cc450736` |
| Icon file count | 17 |
| Icon tree SHA-256 | `0e6e7fd7de52650f896b0dd6eb0343b7dce7206d6becbd5b4ec8c484612503b8` |
| Audit manifest | `assets/brand-asset-manifest.json` |

These files are not licensed under Apache-2.0 or CC BY 4.0. The limited brand license permits keeping unchanged copies in an unmodified Coding Lights source snapshot, unmodified build, official application package, or local development, testing, CI, and contribution forks or pull requests to Coding Lights. It does not grant permission to modify the artwork or distribute a modified build, fork, product, or service under Coding Lights branding. The Coding Lights name and trademark use are also governed by [`TRADEMARKS.md`](TRADEMARKS.md); no distribution may imply sponsorship, endorsement, official status, or affiliation that does not exist.

## Offline break videos

**Availability**: This source repository does not include or host downloads for the optional offline media pack (~220 MB). Clean source builds work without it using built-in lightweight break reminders and optional user-selected local eye exercise videos.

If you already hold a verified copy of the eight-file pack, place its <code>media</code> directory in <code>apps/desktop/optional/</code> before starting development or building. Keep the attribution and license files outside that directory. The build checks every size and SHA-256 digest and rejects an incomplete or changed pack. Move the optional directory out of the checkout to return to the lightweight build. No media is downloaded at runtime.

“空格领操 · 好了，换我们值班” and “空格街舞 · 即刻开跳” © 2026 xiaoxiao.
The two finished videos are distributed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) ([local license](LICENSES/CC-BY-4.0.txt)). Credit the title and author, retain the applicable credits below, link the license and identify changes. The separate brand assets and trademarks remain subject to their own terms.

| File | Duration | Frame rate | Bytes | SHA-256 |
|---|---:|---:|---:|---|
| <code>eye-break.mp4</code> · 空格领操 | 482.4 s | 25 fps | 59,706,432 | `9f1c14e8e19c0cb0fd1f03cddca9687dc868056d24b9349c5d7959279bda1afa` |
| <code>eye-break.en.mp4</code> · 空格领操 · English audio | 482.4 s | 25 fps | 53,317,119 | `1c124841f5c7c568129b887254794afba57de4084c389c3b11671aab9c228fe9` |
| <code>dance-break.mp4</code> · 即刻开跳 | 60 s | 60 fps | 13,817,007 | `2594dabe171ab96f15801e65569e0add32edb45aaa45384588d324bb68c6c80e` |

The maintainer supplied both 1080p films. These editions scale the full picture to 1280×720 H.264 with the original timing. The Chinese eye exercise retains its original AAC audio. The film and desktop guide share a newly animated opening in which the bird removes and folds its glasses. The dance uses the instrumental track credited below. The masters stay outside the repository. The videos offer optional breaks and make no medical claims.

The transparent desktop bird animations © 2026 xiaoxiao are also distributed under CC BY 4.0. The WebP motion sequences are rendered from the original bird artwork at 30 fps with new flight and invitation gestures and the adapted dance movements credited below. The motion files contain only transparent WebP frames and their bounds. Music plays from the bundled dance film.

| Animation | Bytes | SHA-256 |
|---|---:|---|
| <code>eye-guide.mp4</code> · 空格 · 桌面领操 | 31,851,896 | `a9b8c91cf20d837fd73e996f65c801d2fa2e035427bf2b9adbee358a2a4f40f6` |
| <code>eye-guide.en.mp4</code> · 空格 · 桌面领操 · English audio | 25,462,466 | `08fcda50c67ed6247a582837428f3419a5f89aeaadc826310d1d7bdadf2ebd37` |
| <code>flight.motion</code> | 2,151,558 | `5cbd1b44a64439639b886a3039bbad89cd517a1dc4325a3cf3fdfe466b3a67b8` |
| <code>eye.motion</code> | 4,522,920 | `b0785e4c073eea4153a94ca023c0c2eafdeb9eefb7e8286c805352111a551945` |
| <code>dance.motion</code> | 30,628,472 | `5c91c51f9e591ba40b0b8a0b2225325b85d173749d3f06c895b7fb24618400f0` |

“空格 · 桌面领操” adapts the original bird animation for a transparent desktop, with revised eyes and synchronized beak movements. The 482.4 s H.264 track stores color and opacity side by side at 25 fps. Its AAC soundtrack and chapter timing are unchanged from 空格领操. The credits below apply to both.

### Credits for 空格领操

- The English editions retain the artwork and timing of their Chinese counterparts. Both share one prerecorded English track with [Kokoro Bella (af_bella)](https://huggingface.co/hexgrad/Kokoro-82M/blob/main/VOICES.md), newly synthesized accompaniment and the original nonverbal closing sounds. The voice model is used only in production and is not included in the pack.
- “Salamander Grand Piano V2” by Alexander Holm, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/), via [Tone.js](https://github.com/Tonejs/audio/blob/master/salamander/README). Samples were trimmed, transposed and mixed. The original samples retain their license.
- The choreography follows a [six-part exercise demonstration](https://jyt.fujian.gov.cn/jyyw/jyt/202006/t20200608_5295124.htm). The animation uses an [offline synthesized voice](https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/kokoro.html).

### Credits for 即刻开跳

- Music for the film and desktop dance is [“Good to Go (Instrumental)” by Josh Woodward](https://freemusicarchive.org/music/Josh_Woodward/The_Simple_Life_Part_2_1667/JoshWoodward-TSL-NoVox-207-GoodToGo_1291/), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The 60-second edit starts 4.93 seconds into the recording, adjusts the tempo to match the choreography, normalizes the level and adds fades.
- Motion annotations from the [AIST++ Dance Motion Dataset](https://google.github.io/aistplusplus_dataset/factsfigures.html) © Google LLC, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Excerpts from `gMH_sFM_cAll_d22_mMH3_ch04` and `gLO_sFM_cAll_d15_mLO2_ch17` were retimed, remapped and adapted to the animated bird. The film includes no footage or music from the dataset.
- Ruilong Li, Shan Yang, David A. Ross and Angjoo Kanazawa. *AI Choreographer: Music Conditioned 3D Dance Generation with AIST++*. ICCV 2021.
- Shuhei Tsuchida, Satoru Fukayama, Masahiro Hamasaki and Masataka Goto. *AIST Dance Video Database: Multi-genre, Multi-dancer, and Multi-camera Database for Dance Information Processing*. ISMIR 2019.

Both films use Doto and Space Mono in the rendered artwork. See [font credits](THIRD_PARTY_NOTICES.md).

### Release gate

The source audit checks for license documents and excludes the optional media files from Git. When a pack is present, the desktop build verifies all files against the sizes and SHA-256 digests in the media checker. Distribute the credits and local CC BY 4.0 license alongside the pack.

## User-selected eye exercise videos

Replacement videos selected by users are not project-distributed assets. Coding Lights copies the selected file atomically into the user's local App Support `media` directory, persists only the managed filename rather than the source absolute path, and does not upload either file. The user remains responsible for copyright, privacy, and any other rights needed to use the file.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const files = new Map([
  ["dance-break.mp4", [13_817_007, "2594dabe171ab96f15801e65569e0add32edb45aaa45384588d324bb68c6c80e"]],
  ["dance.motion", [30_628_472, "5c91c51f9e591ba40b0b8a0b2225325b85d173749d3f06c895b7fb24618400f0"]],
  ["eye-break.mp4", [59_706_432, "9f1c14e8e19c0cb0fd1f03cddca9687dc868056d24b9349c5d7959279bda1afa"]],
  ["eye-break.en.mp4", [53_317_119, "1c124841f5c7c568129b887254794afba57de4084c389c3b11671aab9c228fe9"]],
  ["eye-guide.mp4", [31_851_896, "a9b8c91cf20d837fd73e996f65c801d2fa2e035427bf2b9adbee358a2a4f40f6"]],
  ["eye-guide.en.mp4", [25_462_466, "08fcda50c67ed6247a582837428f3419a5f89aeaadc826310d1d7bdadf2ebd37"]],
  ["eye.motion", [4_522_920, "b0785e4c073eea4153a94ca023c0c2eafdeb9eefb7e8286c805352111a551945"]],
  ["flight.motion", [2_151_558, "5cbd1b44a64439639b886a3039bbad89cd517a1dc4325a3cf3fdfe466b3a67b8"]],
]);

// Vite publishes the entire public directory. Only expose an intact pack.
export function mediaDirectory(root = fileURLToPath(new URL("./optional", import.meta.url))) {
  if (!existsSync(root)) return false;
  const media = join(root, "media");
  if (!lstatSync(root).isDirectory() || readdirSync(root).join() !== "media"
      || !lstatSync(media).isDirectory() || readdirSync(media).length !== files.size) {
    throw Error("Expected only the complete media pack under apps/desktop/optional, or remove apps/desktop/optional for a lightweight build. See ASSET_LICENSES.md.");
  }
  for (const [name, [bytes, digest]] of files) {
    const path = join(media, name);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size !== bytes || createHash("sha256").update(readFileSync(path)).digest("hex") !== digest) {
      throw Error("Invalid optional media file: " + name);
    }
  }
  return root;
}

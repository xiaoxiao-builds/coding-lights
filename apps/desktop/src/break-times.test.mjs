import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mediaDirectory } from "../media-pack.mjs";
import { defaultBreakSchedule, editTime, nextBreak } from "./break-times.ts";
import { birdFrames } from "./bird-motion.ts";
import { arrive, entryFrames, flyBack, landing, previewHome, returnFrames } from "./bird-flight.ts";

const plan = { eyeEnabled: true, eyeMinutes: [630,930], danceEnabled: false, danceMinutes: [1200] };
test("separate daily edits, disabled slots and tomorrow's first break", () => {
  const defaults = defaultBreakSchedule();
  assert.equal(defaults.eyeEnabled, false);
  assert.equal(defaults.danceEnabled, false);
  const now = new Date(2026,11,14,15,29);
  const edited = editTime(plan,"eyeMinutes",930,"1545");
  const both = editTime({...edited,danceEnabled:true},"danceMinutes",null,"15：35");
  assert.equal(nextBreak(both,now),"下次 15:35  运动提醒");
  assert.equal(nextBreak(edited,now),"下次 15:45  眼操");
  const late = new Date(2026,11,14,23,59);
  assert.equal(nextBreak(both,late),"明天 10:30  眼操");
  assert.equal(nextBreak({...plan,eyeEnabled:false},now),"提醒已关闭");
  assert.deepEqual(editTime(both,"danceMinutes",935,null).danceMinutes,[1200]);
  for(const value of ["","24:01","18:65","10:30","20:00"]) {
    assert.throws(()=>editTime(plan,"eyeMinutes",null,value));
  }
  assert.throws(()=>editTime(plan,"danceMinutes",1200,null));
});

test("the core build needs no media and rejects a partial pack", (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "lights-media-"));
  t.after(() => rmSync(scratch, {recursive: true}));
  const root = join(scratch, "optional");
  assert.equal(mediaDirectory(root), false);
  mkdirSync(join(root, "media"), {recursive: true});
  assert.throws(() => mediaDirectory(root), /complete media pack/);
});

const pack = mediaDirectory();
test("flight and both desktop routines have a complete set of WebP frames with visible bounds", {skip: !pack}, () => {
  for (const [name,count] of [["flight",entryFrames+returnFrames],["eye",240],["dance",1800]]) {
    const data = readFileSync(join(pack, "media", name+".motion"));
    const buf = data.buffer.slice(data.byteOffset,data.byteOffset+data.length);
    for(const f of birdFrames(buf,count)) {
      assert.equal(data.toString("ascii",f.start+8,f.start+12),"WEBP");
      assert.equal(data.readUInt32LE(f.start+4)+8,f.end-f.start);
      assert.ok(f.center>0 && f.center<640 && f.bottom>0 && f.bottom<360);
    }
    assert.throws(()=>birdFrames(buf.slice(0,-1),count));
  }
});

test("the bird emerges from the actual housing, lands clear of it and flies home", () => {
  for (const [x, side] of [[80, 1], [440, -1]]) {
    for (const y of [0, 40, 88, 346]) {
      for (const expanded of [false, true]) {
        const home = { ...previewHome, x, y, side, expanded };
        const origin = arrive(home, 0);
        const look = arrive(home, 0.5);
        const rest = arrive(home, entryFrames / 30);
        const perch = landing(home);
        assert.equal(origin.x, x);
        assert.equal(origin.y, y + (expanded ? 35 : 23.5));
        assert.ok(y < 80 ? side * (look.x - x) > 59 : look.y < y);
        assert.ok(Math.abs(rest.x - x) > 125);
        assert.ok(Math.abs(rest.y + 76 - perch.feet) < 1);
        assert.ok(perch.feet < 410 && perch.feet - 220 >= 0);
        const dragged = {...rest, x: rest.x + 445, y: rest.y + 175};
        assert.deepEqual(flyBack(home, dragged, 0), dragged);
        const end = flyBack(home, dragged, returnFrames / 30);
        assert.equal(end.x, origin.x);
        assert.equal(end.y, origin.y);
        assert.equal(end.scale, origin.scale);
      }
    }
  }
});

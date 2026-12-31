import { test } from "node:test";
import assert from "node:assert/strict";
import { birdCueAt } from "./bird-cues.ts";

test("each exercise has a setup and four eight-count sets aligned with the original film", () => {
  const chapters = [
    [28.72, 55.68, "第一节"], [94.08, 121.56, "第二节"], [159.92, 197.88, "第三节"],
    [236.24, 290.40, "第四节"], [328.80, 352, "第五节"], [390.40, 415.40, "第六节"],
  ];
  for (const [setup, start, section] of chapters) {
    assert.equal(birdCueAt(false, setup).section, section);
    assert.equal(birdCueAt(false, start - 0.04).beat, undefined);
    for (let i = 0; i < 32; i++) {
      const time = (Math.round(start * 25) + i * 30) / 25;
      const cue = birdCueAt(false, time);
      assert.equal(cue.section, section);
      assert.equal(cue.phase, `第 ${Math.floor(i / 8) + 1} 组 / 共 4 组`);
      assert.equal(cue.beat, i % 8 + 1);
      assert.equal(birdCueAt(false, time + 1.12), cue);
    }
  }
});

test("seeking and resuming preserve the mid-set change and the quiet ending", () => {
  assert.equal(birdCueAt(false, 0).title, "眼保健操");
  assert.equal(birdCueAt(false, 295.16).title, "轻揉太阳穴");
  assert.equal(birdCueAt(false, 295.20).title, "沿眉弓向外");
  assert.equal(birdCueAt(false, 300).title, "轻揉太阳穴");
  assert.equal(birdCueAt(false, 453.80).title, "慢慢睁眼");
  assert.equal(birdCueAt(false, 470), null);
  assert.equal(birdCueAt(false, 480).title, "好了，换我们值班。");
  assert.equal(birdCueAt(false, 482.40), null);
  assert.equal(birdCueAt(false, 305).title, "沿眉弓向外");
});

test("dance dialogue leaves the choreography clear and delivers the closing line in two parts", () => {
  assert.equal(birdCueAt(true, 1).lines, "起来，跟我跳！");
  assert.equal(birdCueAt(true, 27), null);
  assert.equal(birdCueAt(true, 52).lines, "这就坐回去啦？");
  assert.equal(birdCueAt(true, 54).lines, undefined);
  assert.equal(birdCueAt(true, 56).lines, "这儿我盯着。");
  assert.equal(birdCueAt(true, 60), null);
});

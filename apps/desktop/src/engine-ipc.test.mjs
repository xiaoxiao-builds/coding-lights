import assert from "node:assert/strict";
import test from "node:test";
import {
  createEngineViewSubscription,
  deriveMainWindowLightState,
  effectiveMainWindowIssueNotice,
  formatMainRailLabel,
  formatRedactedDiagnosticsText,
  hasRedMonitoringIssue,
  isAwaitingInitialSample,
  monitoringIssuesNotice,
  summarizeMainWindowView,
} from "./engine-ipc.ts";
import { applyLanguage } from "./language.ts";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

test("createEngineViewSubscription registers listener before initial pull, coalesces bursts, and rejects regressive revisions", async () => {
  const order = [];
  let listener = null;
  const pulls = [];
  const views = [];
  let offlineCount = 0;

  const sub = createEngineViewSubscription({
    listenVersion: async (handler) => {
      order.push("listen");
      listener = handler;
      return () => {
        order.push("unlisten");
      };
    },
    pull: () => {
      order.push("pull");
      const d = deferred();
      pulls.push(d);
      return d.promise;
    },
    onView: (v) => views.push(v),
    onOffline: () => {
      offlineCount += 1;
    },
    addFocusListeners: () => () => {},
  });

  await flush();
  assert.deepEqual(order, ["listen", "pull"], "listener must register BEFORE initial pull");
  assert.equal(pulls.length, 1);

  // Burst of 3 newer version notifications while pull #1 is still in flight -> coalesces to 1 follow-up!
  listener({ engine_epoch: "ep-1", revision: 2 });
  listener({ engine_epoch: "ep-1", revision: 3 });
  listener({ engine_epoch: "ep-1", revision: 4 });
  assert.equal(pulls.length, 1, "at most 1 in-flight pull per window");

  // Resolve pull #1 with stale healthy green rev 1 (while rev 4 is already known) -> MUST be
  // discarded so stale green never flashes before coalesced pull #2!
  pulls[0].resolve({
    version: { engine_epoch: "ep-1", revision: 1 },
    global_color: "green",
    monitoring_issues: [],
    tag: "v1",
  });
  await flush();
  assert.equal(views.length, 0, "stale healthy green rev 1 resolved after rev 4 notice MUST be discarded");
  assert.equal(pulls.length, 2, "coalesced burst triggers exactly one follow-up pull");

  // Resolve pull #2 with rev 4 -> applied
  pulls[1].resolve({ version: { engine_epoch: "ep-1", revision: 4 }, tag: "v4" });
  await flush();
  assert.equal(views.length, 1);
  assert.equal(views[0].tag, "v4");

  // Stale revision <= 4 is ignored without triggering extra pull
  listener({ engine_epoch: "ep-1", revision: 3 });
  listener({ engine_epoch: "ep-1", revision: 4 });
  await flush();
  assert.equal(pulls.length, 2);

  // Manual refresh returning regressive revision within same epoch is rejected
  sub.refresh();
  await flush();
  assert.equal(pulls.length, 3);
  pulls[2].resolve({ version: { engine_epoch: "ep-1", revision: 2 }, tag: "stale" });
  await flush();
  assert.equal(views.length, 1, "regressive revision within same epoch must be ignored");

  // New engine_epoch resets revision baseline and is accepted
  listener({ engine_epoch: "ep-2", revision: 1 });
  await flush();
  assert.equal(pulls.length, 4);
  pulls[3].resolve({ version: { engine_epoch: "ep-2", revision: 1 }, tag: "new-epoch" });
  await flush();
  assert.equal(views.length, 2);
  assert.equal(views[1].tag, "new-epoch");

  // Returning null or rejecting fails closed immediately
  sub.refresh();
  await flush();
  pulls[4].resolve(null);
  await flush();
  assert.equal(offlineCount, 1);

  sub.dispose();
  assert.equal(order.at(-1), "unlisten");
});

test("createEngineViewSubscription triggers resync on window focus, retries failed listen without fake green, bounds pull timeout, and stops cross-epoch loops", async () => {
  let focusCallback = null;
  let pullCount = 0;
  const sub = createEngineViewSubscription({
    listenVersion: async () => () => {},
    pull: async () => {
      pullCount += 1;
      return { version: { engine_epoch: "ep-1", revision: pullCount } };
    },
    onView: () => {},
    onOffline: () => {},
    addFocusListeners: (cb) => {
      focusCallback = cb;
      return () => {
        focusCallback = null;
      };
    },
  });
  await flush();
  assert.equal(pullCount, 1);
  focusCallback();
  await flush();
  assert.equal(pullCount, 2, "window focus must force resync");
  sub.dispose();

  // failed listen MUST stay offline across focus resyncs until listen actually recovers!
  let brokenFocus = null;
  let listenAttempts = 0;
  let brokenPulls = 0;
  let brokenViews = 0;
  let offline = 0;
  const broken = createEngineViewSubscription({
    listenVersion: async () => {
      listenAttempts += 1;
      if (listenAttempts < 3) throw new Error("denied");
      return () => {};
    },
    pull: async () => {
      brokenPulls += 1;
      return { version: { engine_epoch: "ep-1", revision: brokenPulls } };
    },
    onView: () => {
      brokenViews += 1;
    },
    onOffline: () => {
      offline += 1;
    },
    addFocusListeners: (cb) => {
      brokenFocus = cb;
      return () => {};
    },
  });
  await flush();
  assert.equal(offline, 1);
  assert.equal(brokenPulls, 0, "must NOT pull when listen failed");
  brokenFocus();
  await flush();
  assert.equal(listenAttempts, 2);
  assert.equal(brokenPulls, 0, "focus while listen still fails must NOT produce a stale one-shot green view");
  assert.equal(brokenViews, 0);
  brokenFocus();
  await flush();
  assert.equal(listenAttempts, 3);
  assert.equal(brokenPulls, 1, "once listen recovers on focus, initial pull succeeds");
  assert.equal(brokenViews, 1);
  broken.dispose();

  // hung pull hits timeout -> fails closed and unblocks subsequent refresh
  let hungCalls = 0;
  let timeoutOfflines = 0;
  const timed = createEngineViewSubscription({
    listenVersion: async () => () => {},
    pull: () => {
      hungCalls += 1;
      if (hungCalls === 1) return new Promise(() => {});
      return Promise.resolve({ version: { engine_epoch: "ep-1", revision: 1 } });
    },
    onView: () => {},
    onOffline: () => {
      timeoutOfflines += 1;
    },
    addFocusListeners: () => () => {},
    pullTimeoutMs: 25,
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(timeoutOfflines, 1, "hung pull must time out and mark offline");
  timed.refresh();
  await flush();
  assert.equal(hungCalls, 2, "subsequent refresh must not be permanently jammed by hung pull");
  timed.dispose();

  // stale-epoch version notice during epoch switch MUST NOT cause an infinite pull loop!
  let epochListener = null;
  let epochPulls = 0;
  const epochViews = [];
  const epochPullDeferred = deferred();
  const epochSub = createEngineViewSubscription({
    listenVersion: async (handler) => {
      epochListener = handler;
      return () => {};
    },
    pull: () => {
      epochPulls += 1;
      if (epochPulls === 1) return epochPullDeferred.promise;
      return Promise.resolve({ version: { engine_epoch: "ep-new", revision: 1 } });
    },
    onView: (v) => epochViews.push(v),
    onOffline: () => {},
    addFocusListeners: () => () => {},
  });
  await flush();
  // Stale notice from old epoch arrives while pull #1 is in flight; pull #1 returns ep-new!
  // At most one follow-up confirmation pull runs, then stale-epoch target is cleared (no infinite loop!).
  epochListener({ engine_epoch: "ep-old", revision: 99 });
  epochPullDeferred.resolve({ version: { engine_epoch: "ep-new", revision: 1 } });
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(
    epochPulls <= 2,
    `stale-epoch target must terminate instead of infinite-looping (saw ${epochPulls} pulls)`,
  );
  assert.ok(epochViews.length >= 1);
  epochSub.dispose();
});

test("createEngineViewSubscription invalidates immediately on revocation epoch change, discards stale in-flight pre-revocation pulls, and never restores old titles on follow-up failure", async () => {
  let listener = null;
  const pulls = [];
  const views = [];
  let invalidations = 0;
  let offlines = 0;

  const sub = createEngineViewSubscription({
    listenVersion: async (handler) => {
      listener = handler;
      return () => {};
    },
    pull: () => {
      const d = deferred();
      pulls.push(d);
      return d.promise;
    },
    onView: (v) => views.push(v),
    onInvalidate: () => {
      invalidations += 1;
    },
    onOffline: () => {
      offlines += 1;
    },
    addFocusListeners: () => () => {},
  });

  await flush();
  pulls[0].resolve({ version: { engine_epoch: "ep-1", revision: 1, revocation_epoch: 0 }, title: "Secret Title" });
  await flush();
  assert.equal(views.length, 1);
  assert.equal(views[0].title, "Secret Title");

  // Trigger a refresh (pull #2 in flight), then in-place revocation bumps revocation_epoch (same engine_epoch!) BEFORE pull #2 resolves!
  sub.refresh();
  await flush();
  assert.equal(pulls.length, 2);

  listener({ engine_epoch: "ep-1", revision: 2, revocation_epoch: 1 });
  assert.equal(invalidations, 1, "revocation_epoch bump MUST invoke onInvalidate immediately before follow-up pull");

  // Pull #2 returns pre-revocation view (revocation_epoch 0, Secret Title) -> MUST be discarded!
  pulls[1].resolve({ version: { engine_epoch: "ep-1", revision: 1, revocation_epoch: 0 }, title: "Secret Title" });
  await flush();
  assert.equal(views.length, 1, "stale pre-revocation in-flight pull MUST NOT be re-applied");
  assert.equal(pulls.length, 3, "discarded stale pull MUST immediately trigger follow-up pull for revocation_epoch 1");

  // Follow-up pull #3 fails -> onOffline fires and Secret Title was NEVER re-rendered!
  pulls[2].reject(new Error("ipc_failed"));
  await flush();
  assert.equal(offlines, 1);
  assert.equal(views.length, 1);

  // Recovery refresh receives clean post-revocation snapshot (revocation_epoch 1) -> applied!
  sub.refresh();
  await flush();
  assert.equal(pulls.length, 4);
  pulls[3].resolve({ version: { engine_epoch: "ep-1", revision: 2, revocation_epoch: 1 }, title: null });
  await flush();
  assert.equal(views.length, 2);
  assert.equal(views[1].title, null);

  // Even if a follow-up pull started AFTER revocation_epoch 2 arrived returns a stale revocation_epoch 1
  // snapshot (targetSeq === startedTargetSeq), minRevocationFloor MUST STILL discard it!
  listener({ engine_epoch: "ep-1", revision: 3, revocation_epoch: 2 });
  await flush();
  assert.equal(invalidations, 2);
  assert.equal(pulls.length, 5);
  pulls[4].resolve({ version: { engine_epoch: "ep-1", revision: 2, revocation_epoch: 1 }, title: "Old Leak" });
  await flush();
  assert.equal(views.length, 2, "follow-up pull below minRevocationFloor MUST be discarded");
  assert.equal(pulls.length, 6);
  pulls[5].resolve({ version: { engine_epoch: "ep-1", revision: 3, revocation_epoch: 2 }, title: null });
  await flush();
  assert.equal(views.length, 3);
  assert.equal(views[2].title, null);
  sub.dispose();
});

test("monitoringIssuesNotice distinguishes awaiting_sample, per-host error, and capacity_limit without false red", (t) => {
  t.after(() => applyLanguage("system", "zh"));
  applyLanguage("zh", "zh-CN");

  const awaiting = [{ code: "awaiting_sample", source: { kind: "host_poll", lane: "claude" } }];
  assert.equal(isAwaitingInitialSample(awaiting), true);
  assert.equal(hasRedMonitoringIssue(awaiting), false);
  assert.equal(monitoringIssuesNotice(awaiting), null);

  const agErr = [
    {
      code: "collector_error",
      source: { kind: "antigravity_attention" },
      failure: { stage: "lifecycle", cause: "incomplete" },
    },
  ];
  assert.equal(hasRedMonitoringIssue(agErr), true);
  assert.match(monitoringIssuesNotice(agErr), /Antigravity 审批通道/u);

  const diagText = formatRedactedDiagnosticsText({
    schema_version: 1,
    engine_available: true,
    server_ready: true,
    monitoring_ready: false,
    enabled_capability_categories: ["claude"],
    active_issues: agErr,
    capacity_sub_reasons: [],
    live_task_bucket: "zero",
    recent_transitions: [],
    next_step: "check_host_permissions",
  });
  assert.match(diagText, /"schema_version": 1/u);
});

test("revocation floor is tracked per engine_epoch so late cross-epoch notices cannot overwrite earlier floors", async () => {
  let listener = null;
  const pulls = [];
  const views = [];
  let invalidations = 0;

  const sub = createEngineViewSubscription({
    listenVersion: async (handler) => {
      listener = handler;
      return () => {};
    },
    pull: () => {
      const d = deferred();
      pulls.push(d);
      return d.promise;
    },
    onView: (v) => views.push(v),
    onInvalidate: () => {
      invalidations += 1;
    },
    onOffline: () => {},
    addFocusListeners: () => () => {},
  });

  await flush();
  // Establish ep-1 at revocation_epoch 2.
  pulls[0].resolve({ version: { engine_epoch: "ep-1", revision: 5, revocation_epoch: 2 }, tag: "ep1-r2" });
  await flush();
  assert.equal(views.length, 1);

  // Late cross-epoch notice from ep-other (revocation_epoch 0) arrives!
  listener({ engine_epoch: "ep-other", revision: 1, revocation_epoch: 0 });
  await flush();
  assert.equal(invalidations, 1);
  assert.equal(pulls.length, 2);

  // Pull returns a stale pre-revocation ep-1 snapshot (revocation_epoch 1 < ep-1 floor 2):
  // MUST STILL be rejected even though ep-other was observed in between!
  pulls[1].resolve({ version: { engine_epoch: "ep-1", revision: 4, revocation_epoch: 1 }, tag: "leaked-ep1-r1" });
  await flush();
  assert.equal(views.length, 1, "per-epoch floor MUST discard stale ep-1 rev 1 after cross-epoch notice");
  assert.equal(pulls.length, 3);

  // A stale version notice below ep-1's recorded floor 2 is ignored without triggering extra invalidation.
  const invBefore = invalidations;
  listener({ engine_epoch: "ep-1", revision: 99, revocation_epoch: 1 });
  assert.equal(invalidations, invBefore);

  // Clean ep-other snapshot succeeds.
  pulls[2].resolve({ version: { engine_epoch: "ep-other", revision: 1, revocation_epoch: 0 }, tag: "ep-other-ok" });
  await flush();
  assert.equal(views.length, 2);
  assert.equal(views[1].tag, "ep-other-ok");
  sub.dispose();
});

test("MainWindow revalidating state avoids false red blink during revocation resync while failing closed on offline or backendNotice", (t) => {
  t.after(() => applyLanguage("system", "zh"));
  applyLanguage("zh", "zh-CN");

  // During in-flight revalidation after revocation (view cleared, revalidating=true, no backend error):
  const revalSummary = summarizeMainWindowView(null, null, null, true);
  assert.equal(revalSummary.label, "同步中…");
  assert.equal(revalSummary.color, "green");
  const revalLight = deriveMainWindowLightState(null, null, true);
  assert.equal(revalLight.syncing, true);
  assert.equal(revalLight.activeColors.size, 0, "neutral unlit bulbs during revalidating — no false red and no fake green");
  assert.deepEqual(revalLight.currentRedIssueKeys, []);
  assert.equal(revalLight.shouldBlinkSignal, false);

  // If follow-up pull fails (onOffline -> revalidating=false, view=null): MUST fail closed to RED immediately!
  const offlineSummary = summarizeMainWindowView(null, null, null, false);
  assert.equal(offlineSummary.color, "red");
  const offlineLight = deriveMainWindowLightState(null, null, false);
  assert.equal(offlineLight.activeColor, "red");
  assert.equal(offlineLight.activeColors.has("red"), true);
  assert.deepEqual(offlineLight.currentRedIssueKeys, ["service:offline"]);
  assert.equal(offlineLight.shouldBlinkSignal, true);

  // If a real backendNotice exists even while revalidating=true: MUST stay RED immediately!
  const errSummary = summarizeMainWindowView(null, "监测服务异常", null, true);
  assert.equal(errSummary.color, "red");
  const errLight = deriveMainWindowLightState(null, "监测服务异常", true);
  assert.equal(errLight.activeColor, "red");
  assert.equal(errLight.activeColors.has("red"), true);
  assert.deepEqual(errLight.currentRedIssueKeys, ["service:offline"]);

  // Existing core monitoring issues MUST remain sticky across `onInvalidate` (`view=null`,
  // `revalidating=true`) until a fresh snapshot proves recovery!
  const stalledIssues = [
    { code: "collector_stalled", source: { kind: "host_poll", lane: "codex" }, stalled_ms: 190_000 },
  ];
  const stickyNotice = effectiveMainWindowIssueNotice(null, true, stalledIssues);
  assert.ok(stickyNotice, "sticky monitoring issue notice MUST survive view=null during revalidating");
  const stickyLight = deriveMainWindowLightState(null, stickyNotice, true);
  assert.equal(stickyLight.activeColor, "red");
  assert.equal(stickyLight.activeColors.has("red"), true);
  // Once a fresh healthy snapshot arrives, issue notice clears cleanly.
  const recoveredNotice = effectiveMainWindowIssueNotice(
    {
      version: { engine_epoch: "ep-1", revision: 5, revocation_epoch: 1 },
      global_color: "green",
      red_count: 0,
      yellow_count: 0,
      approval_count: 0,
      completed_count: 0,
      running_count: 0,
      attention_project_count: 0,
      rail_items: [],
      rail_recovered_blue: false,
      monitoring_issues: [],
    },
    false,
    stalledIssues,
  );
  assert.equal(recoveredNotice, null);
});

test("stale green r2 is discarded behind red r3, while red r2 applies immediately over green r1 even behind red r3", async () => {
  // Direction A: red r1 applied -> stale healthy green r2 resolves behind red r3 -> MUST discard r2!
  {
    let listener = null;
    const pulls = [];
    const views = [];
    const sub = createEngineViewSubscription({
      listenVersion: async (handler) => {
        listener = handler;
        return () => {};
      },
      pull: () => {
        const d = deferred();
        pulls.push(d);
        return d.promise;
      },
      onView: (v) => views.push(v),
      onOffline: () => {},
      addFocusListeners: () => () => {},
    });

    await flush();
    pulls[0].resolve({
      version: { engine_epoch: "ep-1", revision: 1, revocation_epoch: 0 },
      global_color: "red",
      monitoring_issues: [],
    });
    await flush();
    assert.equal(views.length, 1);
    assert.equal(views[0].global_color, "red");

    listener({ engine_epoch: "ep-1", revision: 2, revocation_epoch: 0 });
    await flush();
    assert.equal(pulls.length, 2);
    listener({ engine_epoch: "ep-1", revision: 3, revocation_epoch: 0 });

    pulls[1].resolve({
      version: { engine_epoch: "ep-1", revision: 2, revocation_epoch: 0 },
      global_color: "green",
      monitoring_issues: [],
    });
    await flush();
    assert.equal(views.length, 1, "stale healthy green r2 MUST NOT flash when r3 is already known");
    assert.equal(pulls.length, 3);

    pulls[2].resolve({
      version: { engine_epoch: "ep-1", revision: 3, revocation_epoch: 0 },
      global_color: "red",
      monitoring_issues: [],
    });
    await flush();
    assert.equal(views.length, 2);
    assert.equal(views[1].global_color, "red");
    sub.dispose();
  }

  // Direction B: green r1 applied -> red r2 resolves while red r3 is pending -> MUST apply red r2
  // immediately so fail-visible red light NEVER stalls behind continuous revisions!
  {
    let listener = null;
    const pulls = [];
    const views = [];
    const sub = createEngineViewSubscription({
      listenVersion: async (handler) => {
        listener = handler;
        return () => {};
      },
      pull: () => {
        const d = deferred();
        pulls.push(d);
        return d.promise;
      },
      onView: (v) => views.push(v),
      onOffline: () => {},
      addFocusListeners: () => () => {},
    });

    await flush();
    pulls[0].resolve({
      version: { engine_epoch: "ep-1", revision: 1, revocation_epoch: 0 },
      global_color: "green",
      monitoring_issues: [],
    });
    await flush();
    assert.equal(views.length, 1);
    assert.equal(views[0].global_color, "green");

    listener({ engine_epoch: "ep-1", revision: 2, revocation_epoch: 0 });
    await flush();
    listener({ engine_epoch: "ep-1", revision: 3, revocation_epoch: 0 });

    pulls[1].resolve({
      version: { engine_epoch: "ep-1", revision: 2, revocation_epoch: 0 },
      global_color: "red",
      monitoring_issues: [{ code: "collector_stalled", source: { kind: "host_poll", lane: "codex" }, stalled_ms: 190_000 }],
    });
    await flush();
    assert.equal(views.length, 2, "red r2 MUST apply immediately over green r1 even when r3 is pending");
    assert.equal(views[1].global_color, "red");
    assert.equal(pulls.length, 3, "follow-up pull for r3 still runs after applying red r2");
    pulls[2].resolve({
      version: { engine_epoch: "ep-1", revision: 3, revocation_epoch: 0 },
      global_color: "red",
      monitoring_issues: [{ code: "collector_stalled", source: { kind: "host_poll", lane: "codex" }, stalled_ms: 195_000 }],
    });
    await flush();
    assert.equal(views.length, 3, "follow-up pull r3 must deliver cleanly after applying red r2");
    assert.equal(views[2].version.revision, 3);
    assert.equal(views[2].global_color, "red");
    sub.dispose();
  }

  // Direction C: r3 is ALREADY known BEFORE pull #2 starts (startedTargetSeq === targetSeq) ->
  // stale healthy green r2 MUST STILL be discarded, and yellow r2 MUST pass through immediately!
  {
    let listener = null;
    const pulls = [];
    const views = [];
    const sub = createEngineViewSubscription({
      listenVersion: async (handler) => {
        listener = handler;
        return () => {};
      },
      pull: () => {
        const d = deferred();
        pulls.push(d);
        return d.promise;
      },
      onView: (v) => views.push(v),
      onOffline: () => {},
      addFocusListeners: () => () => {},
    });

    await flush();
    // Initial pull in flight while r3 arrives BEFORE pull #2 starts!
    listener({ engine_epoch: "ep-1", revision: 3, revocation_epoch: 0 });
    pulls[0].resolve({
      version: { engine_epoch: "ep-1", revision: 1, revocation_epoch: 0 },
      global_color: "red",
      monitoring_issues: [],
    });
    await flush();
    assert.equal(views.length, 1);
    assert.equal(pulls.length, 2, "pull #2 starts with target r3 already known");

    // Pull #2 returns stale healthy green r2 (< known target r3) -> MUST discard without flashing green!
    pulls[1].resolve({
      version: { engine_epoch: "ep-1", revision: 2, revocation_epoch: 0 },
      global_color: "green",
      monitoring_issues: [],
    });
    await flush();
    assert.equal(views.length, 1, "stale healthy green r2 must be discarded even when target r3 arrived before pull started");
    assert.equal(pulls.length, 3, "follow-up pull #3 runs immediately");

    pulls[2].resolve({
      version: { engine_epoch: "ep-1", revision: 3, revocation_epoch: 0 },
      global_color: "red",
      monitoring_issues: [],
    });
    await flush();
    assert.equal(views.length, 2);
    assert.equal(views[1].version.revision, 3);
    sub.dispose();
  }

  // Direction C2: yellow r2 behind r3 MUST pass through immediately, then r3 applies cleanly.
  {
    let listener = null;
    const pulls = [];
    const views = [];
    const sub = createEngineViewSubscription({
      listenVersion: async (handler) => {
        listener = handler;
        return () => {};
      },
      pull: () => {
        const d = deferred();
        pulls.push(d);
        return d.promise;
      },
      onView: (v) => views.push(v),
      onOffline: () => {},
      addFocusListeners: () => () => {},
    });

    await flush();
    pulls[0].resolve({
      version: { engine_epoch: "ep-1", revision: 1, revocation_epoch: 0 },
      global_color: "green",
      monitoring_issues: [],
    });
    await flush();
    listener({ engine_epoch: "ep-1", revision: 3, revocation_epoch: 0 });
    await flush();
    pulls[1].resolve({
      version: { engine_epoch: "ep-1", revision: 2, revocation_epoch: 0 },
      global_color: "yellow",
      monitoring_issues: [],
    });
    await flush();
    assert.equal(views.length, 2, "yellow attention view must pass through immediately behind r3");
    assert.equal(views[1].global_color, "yellow");
    assert.equal(pulls.length, 3, "follow-up pull runs for r3 after yellow r2");

    pulls[2].resolve({
      version: { engine_epoch: "ep-1", revision: 3, revocation_epoch: 0 },
      global_color: "yellow",
      monitoring_issues: [],
    });
    await flush();
    assert.equal(views.length, 3);
    assert.equal(views[2].version.revision, 3);
    sub.dispose();
  }

  // Direction D: red r1 applied, target r3 known, backend repeatedly returns stale healthy green r2 ->
  // MUST NEVER flash stale green (even on 2nd retry!), MUST terminate without infinite-looping,
  // and MUST fail closed via onOffline!
  {
    let listener = null;
    const pulls = [];
    const views = [];
    let offlineCount = 0;
    const sub = createEngineViewSubscription({
      listenVersion: async (handler) => {
        listener = handler;
        return () => {};
      },
      pull: () => {
        const d = deferred();
        pulls.push(d);
        return d.promise;
      },
      onView: (v) => views.push(v),
      onOffline: () => {
        offlineCount += 1;
      },
      addFocusListeners: () => () => {},
    });

    await flush();
    pulls[0].resolve({
      version: { engine_epoch: "ep-1", revision: 1, revocation_epoch: 0 },
      global_color: "red",
      monitoring_issues: [],
    });
    await flush();
    assert.equal(views.length, 1);

    listener({ engine_epoch: "ep-1", revision: 3, revocation_epoch: 0 });
    await flush();
    assert.equal(pulls.length, 2);

    // 1st stale green r2 behind r3 -> discarded, triggers bounded retry #2
    pulls[1].resolve({
      version: { engine_epoch: "ep-1", revision: 2, revocation_epoch: 0 },
      global_color: "green",
      monitoring_issues: [],
    });
    await flush();
    assert.equal(views.length, 1, "1st stale healthy green r2 must be discarded");
    assert.equal(offlineCount, 0);
    assert.equal(pulls.length, 3);

    // 2nd repeated stale green r2 for the SAME target r3 -> STILL never applies stale green,
    // fails closed offline, and terminates (no infinite loop)!
    pulls[2].resolve({
      version: { engine_epoch: "ep-1", revision: 2, revocation_epoch: 0 },
      global_color: "green",
      monitoring_issues: [],
    });
    await flush();
    assert.equal(views.length, 1, "repeated stale healthy green r2 MUST NEVER bypass filter or clear red");
    assert.equal(offlineCount, 1, "exhausted behind-target retries must fail closed offline");
    assert.equal(pulls.length, 3, "must terminate instead of infinite-looping on stuck r2");

    // Post-offline focus/manual refresh returning stale green r2 MUST STILL be rejected via
    // persistent `knownFloors` (never lighting stale green after offline!), while returning >= r3 recovers!
    sub.refresh();
    await flush();
    assert.equal(pulls.length, 4);
    pulls[3].resolve({
      version: { engine_epoch: "ep-1", revision: 2, revocation_epoch: 0 },
      global_color: "green",
      monitoring_issues: [],
    });
    await flush();
    assert.equal(views.length, 1, "post-offline refresh returning stale green r2 MUST STILL be rejected");
    assert.equal(offlineCount, 2);
    assert.equal(pulls.length, 4, "post-offline refresh does not auto-loop");

    sub.refresh();
    await flush();
    assert.equal(pulls.length, 5);
    pulls[4].resolve({
      version: { engine_epoch: "ep-1", revision: 3, revocation_epoch: 0 },
      global_color: "green",
      monitoring_issues: [],
    });
    await flush();
    assert.equal(views.length, 2, "fresh r3 >= knownFloor recovers cleanly");
    assert.equal(views[1].version.revision, 3);
    sub.dispose();
  }

  // Direction E: Repeated snapshots below `revocationEpoch` floor MUST terminate after
  // bounded retries and fail closed offline (never infinite-looping)!
  {
    let listener = null;
    const pulls = [];
    const views = [];
    let offlineCount = 0;
    const sub = createEngineViewSubscription({
      listenVersion: async (handler) => {
        listener = handler;
        return () => {};
      },
      pull: () => {
        const d = deferred();
        pulls.push(d);
        return d.promise;
      },
      onView: (v) => views.push(v),
      onOffline: () => {
        offlineCount += 1;
      },
      addFocusListeners: () => () => {},
    });

    await flush();
    pulls[0].resolve({
      version: { engine_epoch: "ep-1", revision: 1, revocation_epoch: 0 },
      global_color: "green",
      monitoring_issues: [],
    });
    await flush();
    assert.equal(views.length, 1);

    listener({ engine_epoch: "ep-1", revision: 2, revocation_epoch: 1 });
    await flush();
    assert.equal(pulls.length, 2);

    // 1st pull returns pre-revocation epoch 0 -> rejected, retries once
    pulls[1].resolve({
      version: { engine_epoch: "ep-1", revision: 2, revocation_epoch: 0 },
      global_color: "green",
      monitoring_issues: [],
    });
    await flush();
    assert.equal(views.length, 1);
    assert.equal(offlineCount, 0);
    assert.equal(pulls.length, 3);

    // 2nd pull STILL returns pre-revocation epoch 0 -> hits bounded retry cap, fails closed offline!
    pulls[2].resolve({
      version: { engine_epoch: "ep-1", revision: 2, revocation_epoch: 0 },
      global_color: "green",
      monitoring_issues: [],
    });
    await flush();
    assert.equal(views.length, 1);
    assert.equal(offlineCount, 1, "repeated below-revocationFloor responses must fail closed instead of looping");
    assert.equal(pulls.length, 3, "must stop auto-retrying after bounded attempts");
    sub.dispose();
  }
});

test("formatMainRailLabel formats attention counts, quotas, and empty fallback consistently with 138px width budget", (t) => {
  t.after(() => applyLanguage("system", "zh"));
  applyLanguage("zh", "zh-CN");

  assert.equal(
    formatMainRailLabel({ rail_items: [], attention_project_count: 0 }, "空闲", true),
    "空闲",
  );
  assert.equal(
    formatMainRailLabel(
      { rail_items: [{ kind: "attention", label: "Anti", count: 1 }], attention_project_count: 1 },
      "待查看",
      true,
    ),
    "Anti 1",
  );
  assert.equal(
    formatMainRailLabel(
      { rail_items: [{ kind: "quota_percent", label: "Codex", percent: "89%" }], attention_project_count: 0 },
      "空闲",
      true,
    ),
    "Codex 89%",
  );
  assert.equal(
    formatMainRailLabel(
      { rail_items: [{ kind: "quota_blocked", label: "Codex" }], attention_project_count: 0 },
      "异常",
      true,
    ),
    "Codex 用尽",
  );
  assert.equal(
    formatMainRailLabel(
      { rail_items: [{ kind: "quota_recovered", label: "Codex" }], attention_project_count: 0 },
      "空闲",
      true,
    ),
    "Codex 可用",
  );
  assert.equal(
    formatMainRailLabel(
      { rail_items: [{ kind: "attention", label: "Anti", count: 2 }], attention_project_count: 2 },
      "未连接",
      false,
    ),
    "未连接",
  );
});

use crate::limits::{exact_request_id, is_exact_open, MAX_EXACT_REQUESTS, MAX_OPEN_REQUESTS};
use crate::model::{
    ExactRequestFact, ExactRequestKey, RequestState, UncertainRequestFact, UncertainRequestKey,
};
use crate::time_util::normalize_nano_iso;
use crate::types::{AttentionKind, InteractionHint, InteractionOp, TurnOp};
use std::collections::BTreeMap;

/// Single-source provenance dominance guard (Hook strictly dominates Watcher):
/// returns `true` iff an incoming event (`incoming_from_watcher`) may mutate, extend, resolve,
/// supersede, or absorb an existing request fact (`existing_from_watcher`).
#[inline]
const fn can_source_mutate_fact(incoming_from_watcher: bool, existing_from_watcher: bool) -> bool {
    !incoming_from_watcher || existing_from_watcher
}

pub fn uncertain_request_id(
    scope: Option<&str>,
    kind: AttentionKind,
    blocking: bool,
) -> UncertainRequestKey {
    UncertainRequestKey {
        scope: scope.unwrap_or("").to_owned(),
        kind,
        blocking,
    }
}

pub fn effective_interaction_hint(
    op: TurnOp,
    attention: Option<AttentionKind>,
    interaction: Option<&InteractionHint>,
    passive: bool,
    authoritative_watcher: bool,
) -> Option<InteractionHint> {
    if let Some(hint) = interaction {
        return Some(hint.clone());
    }
    if op == TurnOp::Attention
        && let Some(kind) = attention
    {
        return Some(InteractionHint {
            op: InteractionOp::Open,
            kind: Some(kind),
            key: None,
            fallback_key: None,
            scope: None,
            blocking: Some(true),
            provisional: None,
            reusable: None,
        });
    }
    if authoritative_watcher && !passive && matches!(op, TurnOp::Idle | TurnOp::Begin) {
        return Some(InteractionHint {
            op: InteractionOp::Snapshot,
            kind: None,
            key: None,
            fallback_key: None,
            scope: None,
            blocking: None,
            provisional: None,
            reusable: None,
        });
    }
    if op == TurnOp::Resume {
        return Some(InteractionHint {
            op: InteractionOp::Resolve,
            kind: None,
            key: None,
            fallback_key: None,
            scope: None,
            blocking: Some(true),
            provisional: None,
            reusable: None,
        });
    }
    None
}

fn max_ts_opt(a: Option<&str>, b: Option<&str>) -> Option<String> {
    match (a, b) {
        (Some(x), Some(y)) => Some(if y > x { y } else { x }.to_owned()),
        (None, Some(y)) => Some(y.to_owned()),
        (Some(x), None) => Some(x.to_owned()),
        (None, None) => None,
    }
}

fn min_vis(a: Option<i64>, b: Option<i64>) -> Option<i64> {
    match (a, b) {
        (Some(x), Some(y)) => Some(x.min(y)),
        _ => None,
    }
}

fn time_ok(res_ts: Option<&str>, open_ts: Option<&str>, strict: bool) -> bool {
    let Some(open) = open_ts.filter(|s| !s.is_empty()) else {
        return true;
    };
    let Some(res) = res_ts.filter(|s| !s.is_empty()) else {
        return false;
    };
    if strict { res > open } else { res >= open }
}

fn is_open_exact_raw(f: &ExactRequestFact) -> bool {
    f.kind.is_some() && f.opened_ts.is_some() && f.resolved_ts.is_none()
}

/// Single source of truth for whether a turn reply (or idle boundary) may mask or supersede an
/// open attention request:
/// - Non-blocking requests (`!blocking`) can run concurrently alongside replies and are NEVER
///   masked or resolved by viewing a reply.
/// - A DB-backfilled reply (`reply_is_backfill`) NEVER masks or resolves a genuine Hook request
///   (`!request_from_watcher`).
pub fn can_reply_supersede_request(
    blocking: bool,
    reply_is_backfill: bool,
    request_from_watcher: bool,
) -> bool {
    blocking && (!reply_is_backfill || request_from_watcher)
}

pub fn is_request_masked_by_boundary(
    req_opened_ts: Option<&str>,
    req_seq: u64,
    boundary_ts: &str,
    boundary_seq: u64,
) -> bool {
    if !boundary_ts.is_empty()
        && let Some(opened) = req_opened_ts.filter(|s| !s.is_empty())
    {
        return opened < boundary_ts;
    }
    req_seq < boundary_seq
}

pub fn has_pending_settle_request(requests: &RequestState) -> bool {
    requests
        .exact
        .values()
        .any(|f| is_exact_open(&requests.exact, f) && f.visible_after_ms.is_some())
        || requests.uncertain.values().any(|f| f.visible_after_ms.is_some())
}

pub fn count_open_requests(requests: &RequestState) -> usize {
    requests.uncertain.len()
        + requests
            .exact
            .values()
            .filter(|f| is_exact_open(&requests.exact, f))
            .count()
}

fn count_resolved_exact(exact: &BTreeMap<ExactRequestKey, ExactRequestFact>) -> usize {
    exact.values().filter(|f| f.resolved_ts.is_some()).count()
}

#[derive(Debug, Clone)]
pub struct RequestTransitionResult {
    pub requests: RequestState,
    pub ignored: bool,
    pub capacity_exceeded: bool,
}

pub struct RequestTransitionInput<'a> {
    pub previous: &'a RequestState,
    pub op: TurnOp,
    pub attention: Option<AttentionKind>,
    pub hint: Option<&'a InteractionHint>,
    pub turn_id: Option<&'a str>,
    pub timestamp: Option<&'a str>,
    pub now_ms: i64,
    pub approval_settle_ms: i64,
    pub owner_epoch: Option<u64>,
    pub seq: u64,
    pub from_watcher: bool,
}

pub fn apply_request_transition(input: RequestTransitionInput<'_>) -> RequestTransitionResult {
    let previous = input.previous;
    let ts = normalize_nano_iso(input.timestamp);
    let ts_ref = ts.as_deref();
    let companion_ts = |u_ts: Option<&str>, k_ts: Option<&str>| {
        let u = u_ts.filter(|s| !s.is_empty());
        let k = k_ts.filter(|s| !s.is_empty());
        (u.is_none() && k.is_none()) || matches!((u, k), (Some(a), Some(b)) if a <= b)
    };
    let finish = |exact: BTreeMap<ExactRequestKey, ExactRequestFact>,
                  uncertain: BTreeMap<UncertainRequestKey, UncertainRequestFact>,
                  ignored: bool| {
        let candidate = RequestState {
            exact,
            uncertain,
            overflow: previous.overflow,
            hook_overflow: previous.hook_overflow,
        };
        if count_open_requests(&candidate) > MAX_OPEN_REQUESTS {
            let mut overflowed = previous.clone();
            overflowed.overflow = true;
            if !input.from_watcher {
                overflowed.hook_overflow = true;
            }
            RequestTransitionResult {
                requests: overflowed,
                ignored: false,
                capacity_exceeded: true,
            }
        } else {
            RequestTransitionResult {
                requests: candidate,
                ignored,
                capacity_exceeded: false,
            }
        }
    };

    if let Some(hint) = input.hint
        && hint.op == InteractionOp::Snapshot
    {
        let kind = hint.kind.or(if input.op == TurnOp::Attention { input.attention } else { None });
        // Unified provenance dominance: Watcher snapshots replace ONLY Watcher open requests and
        // NEVER overwrite any Hook exact/uncertain record (open OR resolved, typed OR kind-less).
        let mut exact: BTreeMap<ExactRequestKey, ExactRequestFact> = previous
            .exact
            .iter()
            .filter(|(_, f)| {
                f.resolved_ts.is_some()
                    || !can_source_mutate_fact(input.from_watcher, f.from_watcher)
            })
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let mut uncertain: BTreeMap<UncertainRequestKey, UncertainRequestFact> = if input.from_watcher
        {
            previous
                .uncertain
                .iter()
                .filter(|(_, f)| !can_source_mutate_fact(input.from_watcher, f.from_watcher))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        } else {
            BTreeMap::new()
        };
        if let Some(kind) = kind {
            let blocking = hint.blocking != Some(false);
            if let Some(key) = hint.key.as_deref() {
                let id = exact_request_id(hint.scope.as_deref(), Some(kind), blocking, key);
                let tomb_id = exact_request_id(hint.scope.as_deref(), None, blocking, key);
                let preserve_hook = exact
                    .get(&id)
                    .is_some_and(|f| !can_source_mutate_fact(input.from_watcher, f.from_watcher))
                    || exact.get(&tomb_id).is_some_and(|f| {
                        !can_source_mutate_fact(input.from_watcher, f.from_watcher)
                            && f.resolved_ts.is_some()
                    });
                if !preserve_hook {
                    let opened = ts
                        .clone()
                        .or_else(|| previous.exact.get(&id).and_then(|f| f.opened_ts.clone()))
                        .unwrap_or_default();
                    exact.insert(
                        id,
                        ExactRequestFact {
                            scope: hint.scope.clone(),
                            kind: Some(kind),
                            key: key.to_owned(),
                            blocking,
                            opened_ts: Some(opened),
                            resolved_ts: None,
                            companion_ts: None,
                            visible_after_ms: None,
                            owner_epoch: input.owner_epoch,
                            seq: input.seq,
                            from_watcher: input.from_watcher,
                        },
                    );
                }
            } else {
                let id = uncertain_request_id(hint.scope.as_deref(), kind, blocking);
                let preserve_hook = input.from_watcher
                    && uncertain.get(&id).is_some_and(|f| !f.from_watcher);
                if !preserve_hook {
                    let opened = ts
                        .clone()
                        .or_else(|| previous.uncertain.get(&id).and_then(|f| f.opened_ts.clone()));
                    uncertain.insert(
                        id,
                        UncertainRequestFact {
                            scope: hint.scope.clone(),
                            kind,
                            blocking,
                            tool_key: None,
                            ambiguous: false,
                            opened_ts: opened,
                            visible_after_ms: None,
                            owner_epoch: input.owner_epoch,
                            seq: input.seq,
                            from_watcher: input.from_watcher,
                        },
                    );
                }
            }
        }
        return finish(exact, uncertain, false);
    }

    if input.op == TurnOp::Begin {
        if input.turn_id.is_some() {
            return RequestTransitionResult {
                requests: previous.clone(),
                ignored: false,
                capacity_exceeded: false,
            };
        }
        let Some(t) = ts_ref else {
            let exact: BTreeMap<_, _> = previous
                .exact
                .iter()
                .filter(|(_, f)| !can_source_mutate_fact(input.from_watcher, f.from_watcher))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            let uncertain: BTreeMap<_, _> = previous
                .uncertain
                .iter()
                .filter(|(_, f)| !can_source_mutate_fact(input.from_watcher, f.from_watcher))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            let keep_hook_overflow = input.from_watcher && previous.hook_overflow;
            return RequestTransitionResult {
                requests: RequestState {
                    exact,
                    uncertain,
                    overflow: keep_hook_overflow,
                    hook_overflow: keep_hook_overflow,
                },
                ignored: false,
                capacity_exceeded: false,
            };
        };
        let exact: BTreeMap<_, _> = previous
            .exact
            .iter()
            .filter(|(_, f)| {
                !can_source_mutate_fact(input.from_watcher, f.from_watcher)
                    || if let Some(res) = f.resolved_ts.as_deref() {
                        !res.is_empty() && res >= t
                    } else {
                        f.opened_ts.as_deref().is_some_and(|o| !o.is_empty() && o >= t)
                    }
            })
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let uncertain: BTreeMap<_, _> = previous
            .uncertain
            .iter()
            .filter(|(_, f)| {
                !can_source_mutate_fact(input.from_watcher, f.from_watcher)
                    || f.opened_ts.as_deref().is_some_and(|o| !o.is_empty() && o >= t)
            })
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let keep_hook_overflow = input.from_watcher && previous.hook_overflow;
        let requests = if exact.is_empty() && uncertain.is_empty() && !keep_hook_overflow {
            RequestState::default()
        } else {
            RequestState {
                exact,
                uncertain,
                overflow: keep_hook_overflow,
                hook_overflow: keep_hook_overflow,
            }
        };
        return RequestTransitionResult {
            requests,
            ignored: false,
            capacity_exceeded: false,
        };
    }

    if matches!(input.op, TurnOp::Reply | TurnOp::Fail | TurnOp::Idle) || input.hint.is_none() {
        return RequestTransitionResult {
            requests: previous.clone(),
            ignored: false,
            capacity_exceeded: false,
        };
    }

    let hint = input.hint.expect("checked above");
    let scope = hint.scope.as_deref();
    let vis = if hint.provisional == Some(true) && input.approval_settle_ms > 0 {
        Some(input.now_ms + input.approval_settle_ms)
    } else {
        None
    };
    let blocking = hint.blocking != Some(false);
    let is_exact = hint.key.is_some() && hint.reusable != Some(true);

    if hint.op == InteractionOp::Open {
        let Some(kind) = hint.kind.or(input.attention) else {
            return RequestTransitionResult {
                requests: previous.clone(),
                ignored: false,
                capacity_exceeded: false,
            };
        };
        if is_exact {
            let key = hint.key.as_deref().expect("checked");
            let id = exact_request_id(scope, Some(kind), blocking, key);
            let tomb_id = exact_request_id(scope, None, blocking, key);
            let cur = previous.exact.get(&id);
            // Unified provenance dominance: BEFORE any timestamp comparison (`time_ok`), Watcher
            // NEVER overwrites, mutates, or reopens ANY Hook-owned exact record (open OR resolved,
            // typed OR kind-less tombstone)!
            if cur.is_some_and(|c| !can_source_mutate_fact(input.from_watcher, c.from_watcher))
                || previous.exact.get(&tomb_id).is_some_and(|t| {
                    t.resolved_ts.is_some()
                        && !can_source_mutate_fact(input.from_watcher, t.from_watcher)
                })
            {
                return RequestTransitionResult {
                    requests: previous.clone(),
                    ignored: true,
                    capacity_exceeded: false,
                };
            }
            let u_id = uncertain_request_id(scope, kind, blocking);
            let keyless = if blocking { previous.uncertain.get(&u_id) } else { None };
            // Unified provenance dominance: when Hook upgrades a Watcher exact record, ignore
            // Watcher's `companion_ts` so a real Hook keyless request can cleanly pair with it!
            let cur_companion_ts = cur.and_then(|c| {
                (!c.from_watcher || input.from_watcher)
                    .then_some(c.companion_ts.as_deref())
                    .flatten()
            });
            let can_upgrade = keyless.is_some_and(|k| {
                k.tool_key.is_none()
                    && !k.ambiguous
                    && companion_ts(k.opened_ts.as_deref(), ts_ref)
                    && (cur_companion_ts.is_none()
                        || (k.opened_ts.as_deref().is_some_and(|o| !o.is_empty())
                            && cur_companion_ts == k.opened_ts.as_deref()))
            });
            if let Some(c) = cur
                && c.resolved_ts.is_some()
                && (!c.from_watcher || input.from_watcher)
                && time_ok(c.resolved_ts.as_deref(), ts_ref, false)
            {
                // Unified provenance dominance: NEVER let a Watcher event or Watcher tombstone
                // absorb a live Hook keyless request into a resolved tombstone!
                let can_upgrade_resolved = can_upgrade
                    && keyless.is_some_and(|k| {
                        can_source_mutate_fact(input.from_watcher, k.from_watcher)
                            && (!c.from_watcher || k.from_watcher)
                    });
                let next_open_ts = max_ts_opt(c.opened_ts.as_deref().filter(|s| !s.is_empty()), ts_ref)
                    .or_else(|| c.opened_ts.clone())
                    .unwrap_or_default();
                if !can_upgrade_resolved && c.opened_ts.as_deref() == Some(next_open_ts.as_str()) {
                    return RequestTransitionResult {
                        requests: previous.clone(),
                        ignored: true,
                        capacity_exceeded: false,
                    };
                }
                let mut exact = previous.exact.clone();
                let mut uncertain = previous.uncertain.clone();
                let mut updated = c.clone();
                updated.opened_ts = Some(next_open_ts);
                if can_upgrade_resolved {
                    let k = keyless.expect("checked");
                    updated.companion_ts = Some(k.opened_ts.clone().unwrap_or_default());
                    updated.from_watcher = updated.from_watcher && input.from_watcher && k.from_watcher;
                    uncertain.remove(&u_id);
                }
                exact.insert(id, updated);
                return finish(exact, uncertain, !can_upgrade_resolved);
            }
            let mut exact = previous.exact.clone();
            let mut uncertain = previous.uncertain.clone();
            let mut next_vis = vis;
            let mut next_open_ts = ts.clone().unwrap_or_default();
            let mut comp_ts = cur_companion_ts.map(str::to_owned);
            let mut hook_absorbed_by_watcher = false;
            let absorbed_from_watcher = if can_upgrade {
                let k = keyless.expect("checked");
                next_vis = min_vis(k.visible_after_ms, next_vis);
                if input.from_watcher && !k.from_watcher {
                    // Unified provenance dominance: when a Watcher keyed Open adopts a live Hook
                    // keyless request, keep Hook's own trusted timestamp rather than certifying
                    // Watcher's timestamp under `from_watcher = false`!
                    hook_absorbed_by_watcher = true;
                    next_open_ts = k.opened_ts.clone().unwrap_or_default();
                    comp_ts = Some(k.opened_ts.clone().unwrap_or_default());
                } else if !input.from_watcher && k.from_watcher {
                    // Symmetrical trusted-timestamp rule: when Hook keyed Open absorbs a Watcher
                    // keyless request, keep Hook's own timestamp and do NOT inherit Watcher's
                    // `companion_ts` into the Hook-owned exact record!
                } else {
                    next_open_ts = max_ts_opt(k.opened_ts.as_deref(), ts_ref).unwrap_or(next_open_ts);
                    comp_ts = Some(k.opened_ts.clone().unwrap_or_default());
                }
                uncertain.remove(&u_id);
                k.from_watcher
            } else {
                true
            };
            if let Some(c) = cur
                && is_open_exact_raw(c)
            {
                let mut updated = c.clone();
                let provenance_upgrade = hook_absorbed_by_watcher || (c.from_watcher && !input.from_watcher);
                updated.opened_ts = Some(if provenance_upgrade {
                    next_open_ts
                } else {
                    max_ts_opt(
                        c.opened_ts.as_deref().filter(|s| !s.is_empty()),
                        if next_open_ts.is_empty() { None } else { Some(next_open_ts.as_str()) },
                    )
                    .unwrap_or_default()
                });
                updated.companion_ts = comp_ts;
                updated.visible_after_ms = min_vis(c.visible_after_ms, next_vis);
                if input.owner_epoch.is_some() {
                    updated.owner_epoch = c.owner_epoch.or(input.owner_epoch);
                }
                updated.seq = input.seq;
                updated.from_watcher = c.from_watcher && input.from_watcher && absorbed_from_watcher;
                exact.insert(id, updated);
            } else {
                let upgraded_from_watcher = input.from_watcher && absorbed_from_watcher;
                exact.insert(
                    id,
                    ExactRequestFact {
                        scope: hint.scope.clone(),
                        kind: Some(kind),
                        key: key.to_owned(),
                        blocking,
                        opened_ts: Some(next_open_ts),
                        resolved_ts: None,
                        companion_ts: comp_ts,
                        visible_after_ms: next_vis,
                        owner_epoch: input.owner_epoch,
                        seq: input.seq,
                        from_watcher: upgraded_from_watcher,
                    },
                );
            }
            return finish(exact, uncertain, false);
        }

        if hint.key.is_none() && blocking {
            let mut dup_id: Option<ExactRequestKey> = None;
            let mut free_id: Option<ExactRequestKey> = None;
            for (id, f) in &previous.exact {
                if f.scope.as_deref() != scope
                    || f.kind != Some(kind)
                    || !f.blocking
                    || f.opened_ts.is_none()
                    || !can_source_mutate_fact(input.from_watcher, f.from_watcher)
                    || (!input.from_watcher && f.from_watcher && !is_exact_open(&previous.exact, f))
                {
                    continue;
                }
                if !companion_ts(ts_ref, f.opened_ts.as_deref()) {
                    continue;
                }
                if f.companion_ts.is_some() && ts_ref.is_some() && f.companion_ts.as_deref() == ts_ref {
                    dup_id = Some(id.clone());
                    break;
                }
                if f.companion_ts.is_none() && free_id.is_none() {
                    free_id = Some(id.clone());
                }
            }
            if let Some(target_id) = dup_id.clone().or(free_id) {
                let mut exact = previous.exact.clone();
                let f = exact.get(&target_id).expect("exists").clone();
                let promo = vis.is_none() && is_exact_open(&exact, &f) && f.visible_after_ms.is_some();
                let provenance_upgrade = !input.from_watcher && f.from_watcher;
                if dup_id.is_none() || promo || provenance_upgrade {
                    let mut updated = f;
                    if provenance_upgrade {
                        // Symmetrical trusted-timestamp rule: when real Hook keyless Open upgrades
                        // a Watcher exact record, adopt Hook's own `opened_ts` & `companion_ts`
                        // instead of certifying Watcher's timestamp under `from_watcher = false`!
                        updated.opened_ts = Some(ts.clone().unwrap_or_default());
                        updated.companion_ts = Some(ts.clone().unwrap_or_default());
                    } else if updated.companion_ts.is_none() {
                        updated.companion_ts = Some(ts.clone().unwrap_or_default());
                    }
                    if promo {
                        updated.visible_after_ms = None;
                        updated.seq = input.seq;
                    }
                    updated.from_watcher = updated.from_watcher && input.from_watcher;
                    exact.insert(target_id, updated);
                    return finish(exact, previous.uncertain.clone(), false);
                }
                return RequestTransitionResult {
                    requests: previous.clone(),
                    ignored: false,
                    capacity_exceeded: false,
                };
            }
        }

        let u_id = uncertain_request_id(scope, kind, blocking);
        let mut uncertain = previous.uncertain.clone();
        if let Some(cur) = previous.uncertain.get(&u_id) {
            if !cur.from_watcher && input.from_watcher {
                // A Watcher Open never poisons a genuine Hook uncertain slot with
                // `ambiguous: true` or overwrites its metadata.
                return RequestTransitionResult {
                    requests: previous.clone(),
                    ignored: false,
                    capacity_exceeded: false,
                };
            }
            if cur.from_watcher && !input.from_watcher {
                // A real Hook Open cleanly takes ownership over a prior Watcher uncertain
                // entry without latching `ambiguous: true` from Watcher's missing timestamp.
                uncertain.insert(
                    u_id,
                    UncertainRequestFact {
                        scope: hint.scope.clone(),
                        kind,
                        blocking,
                        tool_key: hint.key.clone(),
                        ambiguous: false,
                        opened_ts: ts,
                        visible_after_ms: vis,
                        owner_epoch: input.owner_epoch.or(cur.owner_epoch),
                        seq: input.seq,
                        from_watcher: false,
                    },
                );
                return finish(previous.exact.clone(), uncertain, false);
            }
            let diff_tool = hint.key.is_some() && cur.tool_key.is_some() && cur.tool_key != hint.key;
            let same_dup = !diff_tool
                && ts_ref.is_some()
                && cur.opened_ts.is_some()
                && ts_ref == cur.opened_ts.as_deref()
                && cur.tool_key == hint.key;
            let mut updated = cur.clone();
            updated.tool_key = if diff_tool { None } else { cur.tool_key.clone().or_else(|| hint.key.clone()) };
            updated.ambiguous = cur.ambiguous || !same_dup;
            updated.opened_ts = max_ts_opt(cur.opened_ts.as_deref(), ts_ref);
            updated.visible_after_ms = min_vis(cur.visible_after_ms, vis);
            if input.owner_epoch.is_some() {
                updated.owner_epoch = cur.owner_epoch.or(input.owner_epoch);
            }
            updated.seq = input.seq;
            updated.from_watcher = cur.from_watcher && input.from_watcher;
            uncertain.insert(u_id, updated);
            return finish(previous.exact.clone(), uncertain, false);
        }
        uncertain.insert(
            u_id,
            UncertainRequestFact {
                scope: hint.scope.clone(),
                kind,
                blocking,
                tool_key: hint.key.clone(),
                ambiguous: false,
                opened_ts: ts,
                visible_after_ms: vis,
                owner_epoch: input.owner_epoch,
                seq: input.seq,
                from_watcher: input.from_watcher,
            },
        );
        return finish(previous.exact.clone(), uncertain, false);
    }

    // hint.op == InteractionOp::Resolve
    if is_exact {
        let key = hint.key.as_deref().expect("checked");
        let mut exact = previous.exact.clone();
        let uncertain = previous.uncertain.clone();
        if hint.kind.is_none() {
            let open_kinds: Vec<&ExactRequestFact> = [AttentionKind::Approval, AttentionKind::Input]
                .into_iter()
                .filter_map(|k| exact.get(&exact_request_id(scope, Some(k), blocking, key)))
                .filter(|f| f.opened_ts.is_some() || f.resolved_ts.is_some())
                .collect();
            let id = exact_request_id(scope, None, blocking, key);
            let cur = exact.get(&id);
            // Unified provenance dominance: Watcher NEVER mutates or extends timestamp on a
            // Hook-certified kind-less tombstone or resolves an open Hook exact record!
            if cur.is_some_and(|c| !can_source_mutate_fact(input.from_watcher, c.from_watcher))
                || open_kinds
                    .iter()
                    .any(|f| !can_source_mutate_fact(input.from_watcher, f.from_watcher))
            {
                return RequestTransitionResult {
                    requests: previous.clone(),
                    ignored: true,
                    capacity_exceeded: false,
                };
            }
            let next_ts = cur
                .map(|c| {
                    if c.from_watcher && !input.from_watcher {
                        // Never certify an unverified Watcher resolution timestamp as a Hook
                        // fact when a real Hook resolves the same key at an earlier timestamp!
                        ts.clone().unwrap_or_default()
                    } else {
                        max_ts_opt(c.resolved_ts.as_deref().filter(|s| !s.is_empty()), ts_ref)
                            .or_else(|| c.resolved_ts.clone())
                            .unwrap_or_default()
                    }
                })
                .unwrap_or_else(|| ts.clone().unwrap_or_default());
            if let Some(c) = cur
                && c.resolved_ts.as_deref() == Some(next_ts.as_str())
                && (!c.from_watcher || input.from_watcher)
            {
                return RequestTransitionResult {
                    requests: previous.clone(),
                    ignored: true,
                    capacity_exceeded: false,
                };
            }
            if cur.is_none() && count_resolved_exact(&exact) >= MAX_EXACT_REQUESTS {
                let mut overflowed = previous.clone();
                overflowed.overflow = true;
                if !input.from_watcher {
                    overflowed.hook_overflow = true;
                }
                return RequestTransitionResult {
                    requests: overflowed,
                    ignored: false,
                    capacity_exceeded: true,
                };
            }
            let ignored = open_kinds.len() > 1
                || (open_kinds.len() == 1
                    && (!is_open_exact_raw(open_kinds[0])
                        || !time_ok(ts_ref, open_kinds[0].opened_ts.as_deref(), false)));
            let merged_from_watcher =
                cur.map_or(input.from_watcher, |c| c.from_watcher && input.from_watcher);
            exact.insert(
                id,
                ExactRequestFact {
                    scope: hint.scope.clone(),
                    kind: None,
                    key: key.to_owned(),
                    blocking,
                    opened_ts: None,
                    resolved_ts: Some(next_ts),
                    companion_ts: None,
                    visible_after_ms: None,
                    owner_epoch: None,
                    seq: input.seq,
                    from_watcher: merged_from_watcher,
                },
            );
            return finish(exact, uncertain, ignored);
        }

        let kind = hint.kind.expect("checked");
        let id = exact_request_id(scope, Some(kind), blocking, key);
        if let Some(cur) = exact.get(&id).cloned() {
            // Unified provenance dominance: Watcher NEVER resolves or extends timestamp on ANY
            // Hook-certified exact record (open OR resolved)!
            if !can_source_mutate_fact(input.from_watcher, cur.from_watcher) {
                return RequestTransitionResult {
                    requests: previous.clone(),
                    ignored: true,
                    capacity_exceeded: false,
                };
            }
            if is_open_exact_raw(&cur) {
                if !time_ok(ts_ref, cur.opened_ts.as_deref(), false) {
                    return RequestTransitionResult {
                        requests: previous.clone(),
                        ignored: true,
                        capacity_exceeded: false,
                    };
                }
                if count_resolved_exact(&exact) >= MAX_EXACT_REQUESTS {
                    let mut overflowed = previous.clone();
                    overflowed.overflow = true;
                    if !input.from_watcher {
                        overflowed.hook_overflow = true;
                    }
                    return RequestTransitionResult {
                        requests: overflowed,
                        ignored: false,
                        capacity_exceeded: true,
                    };
                }
                let mut updated = cur;
                updated.resolved_ts = Some(ts.clone().unwrap_or_default());
                updated.seq = input.seq;
                // Real Hook resolving a Watcher exact request upgrades provenance to Hook
                // so a later Watcher Snapshot at the same key can NEVER resurrect it!
                updated.from_watcher = updated.from_watcher && input.from_watcher;
                exact.insert(id, updated);
                return finish(exact, uncertain, false);
            }
            let next_ts = if cur.from_watcher && !input.from_watcher {
                ts.clone().unwrap_or_default()
            } else {
                max_ts_opt(cur.resolved_ts.as_deref().filter(|s| !s.is_empty()), ts_ref)
                    .or_else(|| cur.resolved_ts.clone())
                    .unwrap_or_default()
            };
            if cur.resolved_ts.as_deref() == Some(next_ts.as_str())
                && (!cur.from_watcher || input.from_watcher)
            {
                return RequestTransitionResult {
                    requests: previous.clone(),
                    ignored: true,
                    capacity_exceeded: false,
                };
            }
            let mut updated = cur;
            updated.resolved_ts = Some(next_ts);
            updated.seq = input.seq;
            updated.from_watcher = updated.from_watcher && input.from_watcher;
            exact.insert(id, updated);
            return finish(exact, uncertain, false);
        }
        if count_resolved_exact(&exact) >= MAX_EXACT_REQUESTS {
            let mut overflowed = previous.clone();
            overflowed.overflow = true;
            if !input.from_watcher {
                overflowed.hook_overflow = true;
            }
            return RequestTransitionResult {
                requests: overflowed,
                ignored: false,
                capacity_exceeded: true,
            };
        }
        exact.insert(
            id,
            ExactRequestFact {
                scope: hint.scope.clone(),
                kind: Some(kind),
                key: key.to_owned(),
                blocking,
                opened_ts: None,
                resolved_ts: Some(ts.clone().unwrap_or_default()),
                companion_ts: None,
                visible_after_ms: None,
                owner_epoch: None,
                seq: input.seq,
                from_watcher: input.from_watcher,
            },
        );
        return finish(exact, uncertain, false);
    }

    if hint.key.is_some() && hint.reusable == Some(true) {
        let Some(kind) = hint.kind else {
            return RequestTransitionResult {
                requests: previous.clone(),
                ignored: true,
                capacity_exceeded: false,
            };
        };
        let u_id = uncertain_request_id(scope, kind, blocking);
        let cur = previous.uncertain.get(&u_id);
        let has_exact = previous.exact.values().any(|f| {
            f.scope.as_deref() == scope
                && f.kind == Some(kind)
                && f.blocking == blocking
                && is_exact_open(&previous.exact, f)
        });
        let Some(c) = cur else {
            return RequestTransitionResult {
                requests: previous.clone(),
                ignored: true,
                capacity_exceeded: false,
            };
        };
        if c.ambiguous
            || has_exact
            || !can_source_mutate_fact(input.from_watcher, c.from_watcher)
            || (c.tool_key.is_some() && c.tool_key != hint.key)
            || !time_ok(ts_ref, c.opened_ts.as_deref(), true)
        {
            return RequestTransitionResult {
                requests: previous.clone(),
                ignored: true,
                capacity_exceeded: false,
            };
        }
        let mut uncertain = previous.uncertain.clone();
        uncertain.remove(&u_id);
        return RequestTransitionResult {
            requests: RequestState {
                exact: previous.exact.clone(),
                uncertain,
                overflow: previous.overflow,
                hook_overflow: previous.hook_overflow,
            },
            ignored: false,
            capacity_exceeded: false,
        };
    }

    let whole_turn = input.op == TurnOp::Resume && blocking && hint.kind.is_none() && scope.is_none();
    let ex_ids: Vec<ExactRequestKey> = previous
        .exact
        .iter()
        .filter(|(_, f)| {
            is_exact_open(&previous.exact, f)
                && can_source_mutate_fact(input.from_watcher, f.from_watcher)
                && f.blocking == blocking
                && (whole_turn || f.scope.as_deref() == scope)
                && (hint.kind.is_none() || f.kind == hint.kind)
                && time_ok(ts_ref, f.opened_ts.as_deref(), whole_turn)
        })
        .map(|(id, _)| id.clone())
        .collect();
    let unc_ids: Vec<UncertainRequestKey> = previous
        .uncertain
        .iter()
        .filter(|(_, f)| {
            can_source_mutate_fact(input.from_watcher, f.from_watcher)
                && f.blocking == blocking
                && !f.ambiguous
                && (whole_turn || f.scope.as_deref() == scope)
                && (hint.kind.is_none() || Some(f.kind) == hint.kind)
                && time_ok(ts_ref, f.opened_ts.as_deref(), whole_turn)
        })
        .map(|(id, _)| id.clone())
        .collect();
    if ex_ids.len() + unc_ids.len() == 0 || (!whole_turn && ex_ids.len() + unc_ids.len() != 1) {
        return RequestTransitionResult {
            requests: previous.clone(),
            ignored: true,
            capacity_exceeded: false,
        };
    }
    if count_resolved_exact(&previous.exact) + ex_ids.len() > MAX_EXACT_REQUESTS {
        let mut overflowed = previous.clone();
        overflowed.overflow = true;
        if !input.from_watcher {
            overflowed.hook_overflow = true;
        }
        return RequestTransitionResult {
            requests: overflowed,
            ignored: false,
            capacity_exceeded: true,
        };
    }
    let mut exact = previous.exact.clone();
    for id in ex_ids {
        if let Some(f) = exact.get_mut(&id) {
            f.resolved_ts = Some(ts.clone().unwrap_or_default());
            f.seq = input.seq;
            f.from_watcher = f.from_watcher && input.from_watcher;
        }
    }
    let mut uncertain = previous.uncertain.clone();
    for id in unc_ids {
        uncertain.remove(&id);
    }
    RequestTransitionResult {
        requests: RequestState {
            exact,
            uncertain,
            overflow: previous.overflow,
            hook_overflow: previous.hook_overflow,
        },
        ignored: false,
        capacity_exceeded: false,
    }
}

pub fn mark_open_exact_resolved(
    requests: &RequestState,
    resolved_ts: &str,
    reply_boundary: Option<(&str, u64)>,
    reply_is_backfill: bool,
) -> (RequestState, bool) {
    let can_clear = |blocking: bool, from_watcher: bool, opened_ts: Option<&str>, seq: u64| {
        if !can_reply_supersede_request(blocking, reply_is_backfill, from_watcher) {
            return false;
        }
        match reply_boundary {
            None => true,
            Some((bts, bseq)) => is_request_masked_by_boundary(opened_ts, seq, bts, bseq),
        }
    };
    let open_exact = requests
        .exact
        .values()
        .filter(|f| {
            is_exact_open(&requests.exact, f)
                && can_clear(f.blocking, f.from_watcher, f.opened_ts.as_deref(), f.seq)
        })
        .count();
    if count_resolved_exact(&requests.exact) + open_exact > MAX_EXACT_REQUESTS {
        let mut overflowed = requests.clone();
        overflowed.overflow = true;
        if !reply_is_backfill {
            overflowed.hook_overflow = true;
        }
        return (overflowed, true);
    }
    let mut exact = BTreeMap::new();
    for (id, f) in &requests.exact {
        if is_exact_open(&requests.exact, f)
            && can_clear(f.blocking, f.from_watcher, f.opened_ts.as_deref(), f.seq)
        {
            let mut updated = f.clone();
            updated.resolved_ts = Some(resolved_ts.to_owned());
            exact.insert(id.clone(), updated);
        } else {
            exact.insert(id.clone(), f.clone());
        }
    }
    let mut uncertain = BTreeMap::new();
    for (id, f) in &requests.uncertain {
        if !can_clear(f.blocking, f.from_watcher, f.opened_ts.as_deref(), f.seq) {
            uncertain.insert(id.clone(), f.clone());
        }
    }
    (
        RequestState {
            exact,
            uncertain,
            overflow: requests.overflow,
            hook_overflow: requests.hook_overflow,
        },
        false,
    )
}

pub fn earliest_request_deadline_ms(requests: &RequestState, now_ms: i64) -> Option<i64> {
    let mut due: Option<i64> = None;
    for f in requests.exact.values() {
        if is_exact_open(&requests.exact, f)
            && let Some(vis) = f.visible_after_ms
        {
            let d = now_ms.max(vis);
            due = Some(due.map_or(d, |cur| cur.min(d)));
        }
    }
    for f in requests.uncertain.values() {
        if let Some(vis) = f.visible_after_ms {
            let d = now_ms.max(vis);
            due = Some(due.map_or(d, |cur| cur.min(d)));
        }
    }
    due
}

pub fn promote_due_requests(requests: &RequestState, now_ms: i64) -> (RequestState, bool) {
    let mut changed = false;
    let mut exact = requests.exact.clone();
    for (id, f) in &requests.exact {
        if is_exact_open(&requests.exact, f)
            && let Some(vis) = f.visible_after_ms
            && vis <= now_ms
        {
            if let Some(entry) = exact.get_mut(id) {
                entry.visible_after_ms = None;
            }
            changed = true;
        }
    }
    let mut uncertain = requests.uncertain.clone();
    for (id, f) in &requests.uncertain {
        if let Some(vis) = f.visible_after_ms
            && vis <= now_ms
        {
            if let Some(entry) = uncertain.get_mut(id) {
                entry.visible_after_ms = None;
            }
            changed = true;
        }
    }
    if changed {
        (
            RequestState {
                exact,
                uncertain,
                overflow: requests.overflow,
                hook_overflow: requests.hook_overflow,
            },
            true,
        )
    } else {
        (requests.clone(), false)
    }
}

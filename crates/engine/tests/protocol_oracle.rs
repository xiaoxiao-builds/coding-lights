use coding_lights_core::hosts::{
    claude_process_task_id, codex_floor_started_at_ms, connector_completion_id, connector_task_id,
    is_valid_antigravity_process_task_id, ToolRegistry,
};
use coding_lights_core::ingress::validate_incoming_event;
use coding_lights_core::projections::UiSnapshot;
use coding_lights_core::types::{EventPlatform, QuotaObservation};
use coding_lights_engine::Engine;
use serde_json::{json, Value};
use std::path::PathBuf;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("crates/")
        .parent()
        .expect("repo root")
        .to_path_buf()
}

fn project_snapshot_for_oracle(snap: &UiSnapshot) -> Value {
    let projects: Vec<Value> = snap
        .projects
        .iter()
        .map(|p| {
            let tasks: Vec<Value> = p
                .tasks
                .iter()
                .map(|t| {
                    let delegated_models: Vec<Value> = t
                        .delegated_models
                        .as_deref()
                        .unwrap_or(&[])
                        .iter()
                        .map(|m| json!({ "agent": m.agent, "model": m.model }))
                        .collect();
                    json!({
                        "task_id": t.task_id,
                        "agent": t.agent,
                        "source": t.source,
                        "platform": t.platform,
                        "row_kind": t.row_kind,
                        "current_status": t.current_status,
                        "current_color": t.current_color,
                        "client_surface": t.client_surface,
                        "terminal_tty": t.terminal_tty,
                        "title": Value::Null,
                        "pending_attention": Value::Null,
                        "completion_id": t.completion_id,
                        "viewed": false,
                        "delegated_models": delegated_models,
                    })
                })
                .collect();
            json!({
                "project_id": p.project_id,
                "project_name": p.project_name,
                "current_status": p.current_status,
                "current_color": p.current_color,
                "tasks": tasks,
            })
        })
        .collect();
    let quotas: Vec<Value> = snap
        .quotas
        .iter()
        .map(|q| {
            let windows: Vec<Value> = q
                .windows
                .iter()
                .map(|w| {
                    json!({
                        "label": w.key,
                        "remaining_percent": w.remaining_percent,
                        "reset_at": w.reset_at,
                    })
                })
                .collect();
            json!({
                "platform": q.platform,
                "status": q.status,
                "windows": windows,
            })
        })
        .collect();
    let tool_states: Vec<Value> = snap
        .tool_states
        .iter()
        .map(|s| {
            json!({
                "agent": s.agent,
                "quota_phase": s.quota_phase,
                "dismissed": s.dismissed.unwrap_or(false),
            })
        })
        .collect();
    json!({
        "global_color": snap.global_color,
        "monitoring_incomplete": snap.monitoring_incomplete,
        "projects": projects,
        "quotas": quotas,
        "tool_states": tool_states,
    })
}

#[test]
fn identity_compatibility_vectors_match_bit_for_bit() {
    let raw = std::fs::read_to_string(repo_root().join("tests/fixtures/identity-compat.json"))
        .expect("identity-compat.json exists");
    let fixture: Value = serde_json::from_str(&raw).expect("valid JSON");
    assert_eq!(fixture["schema_version"], 1);

    for row in fixture["claude_process_ids"].as_array().expect("array") {
        let family = row["family"].as_str().expect("family");
        let pid = row["pid"].as_u64().expect("pid") as u32;
        let started_at_ms = row["started_at_ms"].as_i64().expect("started_at_ms");
        let expected = row["task_id"].as_str().expect("task_id");
        assert_eq!(claude_process_task_id(family, pid, started_at_ms), expected);
    }

    for row in fixture["codex_started_at_floor"].as_array().expect("array") {
        let raw_ms = row["raw_ms"].as_i64().expect("raw_ms");
        let floored_ms = row["floored_ms"].as_i64().expect("floored_ms");
        assert_eq!(codex_floor_started_at_ms(raw_ms), floored_ms);
    }

    for row in fixture["antigravity_process_task_ids"].as_array().expect("array") {
        let task_id = row["task_id"].as_str().expect("task_id");
        let valid = row["valid"].as_bool().expect("valid");
        assert_eq!(is_valid_antigravity_process_task_id(task_id), valid, "task_id={task_id}");
    }

    for row in fixture["connector_hashes"].as_array().expect("array") {
        let id = row["id"].as_str().expect("id");
        let project_id = row["project_id"].as_str().expect("project_id");
        let session = row["session"].as_str().expect("session");
        let completion = row["completion"].as_str().expect("completion");
        let expected_tid = row["task_id"].as_str().expect("task_id");
        let expected_cid = row["completion_id"].as_str().expect("completion_id");
        let got_tid = connector_task_id(id, project_id, session);
        assert_eq!(got_tid, expected_tid);
        assert_eq!(connector_completion_id(&got_tid, completion), expected_cid);
    }
}

#[test]
fn protocol_oracle_three_layer_per_commit_parity_matches_frozen_corpus() {
    let raw = std::fs::read_to_string(repo_root().join("tests/fixtures/protocol-oracle.json"))
        .expect("protocol-oracle.json exists");
    let fixture: Value = serde_json::from_str(&raw).expect("valid JSON");
    assert_eq!(fixture["schema_version"], 1);

    // Layer 1: Ingress validation
    let mut registry = ToolRegistry::new();
    registry.register_extension("opencode", "OpenCode");
    let ingress_now_ms: i64 = 1_780_308_060_000;
    for item in fixture["ingress_cases"].as_array().expect("ingress_cases") {
        let name = item["name"].as_str().expect("name");
        let payload = &item["payload"];
        let expected_ok = item["expected"]["ok"].as_bool().expect("expected.ok");
        let res = validate_incoming_event(payload, &registry, EventPlatform::Macos, ingress_now_ms);
        assert_eq!(res.is_ok(), expected_ok, "ingress ok mismatch for {name}: {res:?}");
        if !expected_ok {
            let expected_err = item["expected"]["error"].as_str().expect("expected.error");
            assert_eq!(res.unwrap_err(), expected_err, "ingress error mismatch for {name}");
        }
    }

    // Layer 2 & 3: All deep per-commit traces
    for trace in fixture["traces"].as_array().expect("traces") {
        let trace_name = trace["name"].as_str().expect("trace.name");
        let mut virtual_now = trace["start_now_ms"].as_i64().expect("start_now_ms");
        let mut engine = Engine::new(virtual_now);
        if let Some(exts) = trace["extensions"].as_array() {
            for ext in exts {
                engine.register_extension_for_tests(
                    ext["id"].as_str().expect("ext.id"),
                    ext["name"].as_str().expect("ext.name"),
                    virtual_now,
                );
            }
        }
        let steps = trace["steps"].as_array().expect("steps");
        let commits = trace["commits"].as_array().expect("commits");
        assert_eq!(steps.len(), commits.len(), "step/commit count mismatch in {trace_name}");

        for (i, (step, expected)) in steps.iter().zip(commits.iter()).enumerate() {
            match step["type"].as_str().expect("step.type") {
                "event" => {
                    let out = engine.process_raw_event(&step["event"], virtual_now);
                    let exp_ok = expected["ok"].as_bool().expect("ok");
                    assert_eq!(out.decision.ok, exp_ok, "{trace_name}[{i}] ok mismatch: {:?}", out.decision);
                    let got_err = if out.decision.ok {
                        Value::Null
                    } else {
                        Value::String(out.decision.error.unwrap_or_else(|| "error".to_owned()))
                    };
                    assert_eq!(got_err, expected["error"], "{trace_name}[{i}] error mismatch");
                    let got_comp = match out.completed_project_id {
                        Some(pid) => Value::String(pid),
                        None => Value::Null,
                    };
                    assert_eq!(got_comp, expected["completed_project_id"], "{trace_name}[{i}] completed mismatch");
                    assert_eq!(
                        project_snapshot_for_oracle(&out.snapshot),
                        expected["snapshot"],
                        "{trace_name}[{i}] snapshot mismatch"
                    );
                }
                "advance_ms" => {
                    virtual_now += step["ms"].as_i64().expect("ms");
                    let tick = engine.tick(virtual_now);
                    assert_eq!(
                        project_snapshot_for_oracle(&tick.snapshot),
                        expected["snapshot"],
                        "{trace_name}[{i}] tick snapshot mismatch"
                    );
                }
                "quota" => {
                    let obs_val = &step["observation"];
                    let obs = QuotaObservation {
                        platform: obs_val["platform"].as_str().unwrap_or("").to_owned(),
                        sample: obs_val
                            .get("sample")
                            .and_then(|v| serde_json::from_value(v.clone()).ok()),
                        in_use: obs_val.get("in_use").and_then(Value::as_bool),
                        clear: obs_val.get("clear").and_then(Value::as_bool),
                        observed_at_ms: obs_val.get("observed_at_ms").and_then(Value::as_i64),
                        source_generation: obs_val
                            .get("source_generation")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                    };
                    let changed = engine.observe_quota(None, &obs, virtual_now).expect("quota observe");
                    assert_eq!(
                        changed,
                        expected["state_changed"].as_bool().expect("state_changed"),
                        "{trace_name}[{i}] quota changed mismatch"
                    );
                    assert_eq!(
                        project_snapshot_for_oracle(&engine.snapshot()),
                        expected["snapshot"],
                        "{trace_name}[{i}] quota snapshot mismatch"
                    );
                }
                "agent_group_action" => {
                    let agent = step["agent"].as_str().expect("agent");
                    let action = step["action"].as_str().expect("action");
                    let (changed, snap) = if action == "dismiss" {
                        engine.dismiss_agent_group(agent, virtual_now)
                    } else {
                        engine.ack_agent_group_recovery(agent, virtual_now)
                    };
                    assert_eq!(
                        changed,
                        expected["state_changed"].as_bool().expect("state_changed"),
                        "{trace_name}[{i}] group action changed mismatch"
                    );
                    assert_eq!(
                        project_snapshot_for_oracle(&snap),
                        expected["snapshot"],
                        "{trace_name}[{i}] group action snapshot mismatch"
                    );
                }
                other => panic!("Unexpected step type in oracle fixture: {other}"),
            }
        }
    }

    // Layer 2 & 3: All 158 arrival-order permutations per-commit
    let mut total_permutations = 0usize;
    for suite in fixture["permutation_suites"].as_array().expect("permutation_suites") {
        let suite_name = suite["suite"].as_str().expect("suite");
        let start_now_ms = suite["start_now_ms"].as_i64().expect("start_now_ms");
        let advance_after_ms = suite["advance_after_ms"].as_i64().expect("advance_after_ms");
        let seed = suite["seed"].as_array().expect("seed");
        let events = suite["events"].as_array().expect("events");
        let perms = suite["permutations"].as_array().expect("permutations");
        assert_eq!(perms.len(), suite["permutation_count"].as_u64().expect("count") as usize);

        for perm in perms {
            total_permutations += 1;
            let mut virtual_now = start_now_ms;
            let mut engine = Engine::new(virtual_now);
            let mut notifications = 0u64;
            let order_indices = perm["order_indices"].as_array().expect("order_indices");
            let step_commits = perm["step_commits"].as_array().expect("step_commits");

            let mut all_events: Vec<&Value> = seed.iter().collect();
            for idx in order_indices {
                all_events.push(&events[idx.as_u64().expect("idx") as usize]);
            }
            assert_eq!(all_events.len(), step_commits.len());

            for (step_idx, (ev, exp_step)) in all_events.iter().zip(step_commits.iter()).enumerate() {
                let out = engine.process_raw_event(ev, virtual_now);
                assert!(
                    out.decision.ok,
                    "{suite_name} perm {order_indices:?} step {step_idx} failed: {:?}",
                    out.decision
                );
                if out.completed_project_id.is_some() {
                    notifications += 1;
                }
                let got_status = out
                    .snapshot
                    .projects
                    .first()
                    .and_then(|p| p.tasks.first())
                    .map(|t| Value::String(t.current_status.clone()))
                    .unwrap_or(Value::Null);
                let got_step = json!({
                    "status": got_status,
                    "color": out.snapshot.global_color,
                    "notifications": notifications,
                });
                assert_eq!(
                    got_step, *exp_step,
                    "{suite_name} perm {order_indices:?} step {step_idx} mismatch"
                );
            }

            virtual_now += advance_after_ms;
            let tick = engine.tick(virtual_now);
            notifications += tick.settled_notification_projects.len() as u64;
            let final_status = tick
                .snapshot
                .projects
                .first()
                .and_then(|p| p.tasks.first())
                .map(|t| Value::String(t.current_status.clone()))
                .unwrap_or(Value::Null);
            assert_eq!(final_status, perm["final_status"], "{suite_name} perm {order_indices:?} final_status");
            assert_eq!(
                json!(tick.snapshot.global_color),
                perm["final_color"],
                "{suite_name} perm {order_indices:?} final_color"
            );
            assert_eq!(
                notifications,
                perm["final_notifications"].as_u64().expect("final_notifications"),
                "{suite_name} perm {order_indices:?} final_notifications"
            );
            assert_eq!(perm["final_status"], suite["final_invariant"]["status"]);
            assert_eq!(perm["final_color"], suite["final_invariant"]["color"]);
            assert_eq!(perm["final_notifications"], suite["final_invariant"]["notifications"]);
        }
    }
    assert_eq!(total_permutations, 158);
}

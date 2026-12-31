pub mod background;
pub mod connector;
pub mod deadlines;
pub mod delegation;
pub mod diagnostics;
pub mod health;
pub mod hosts;
pub mod ingress;
pub mod interactions;
pub mod internal_event;
pub mod lifecycle;
pub mod limits;
pub mod location;
pub mod model;
pub mod ordering;
pub mod owner;
pub mod projections;
pub mod protocol_ts;
pub mod quota;
pub mod read_receipt;
pub mod receipts;
pub mod reduce;
pub mod session_end;
pub mod session_reduce;
pub mod signal;
pub mod store;
pub mod time_util;
pub mod tool_group;
pub mod turn;
pub mod turn_reduce;
pub mod types;

#[cfg(test)]
mod tests {
    use crate::diagnostics::{
        CountBucket, DiagnosticHint, DiagnosticsRing, DurationBucket, RedactedDiagnostics,
        RedactedTransition, RelativeAgeBucket, DIAGNOSTICS_WINDOW_MS, MAX_DIAGNOSTIC_TRANSITIONS,
    };
    use crate::health::{
        CapacitySubReason, CollectorFailure, FailureCause, FailureStage, MonitorHealth,
        MonitorSource, MonitoringIssue, SampleCoverage, SampleReport, DEFAULT_INITIAL_SAMPLE_TIMEOUT_MS,
        DEFAULT_STALE_THRESHOLD_MS, WAKE_GAP_MS, WAKE_GRACE_MS,
    };
    use crate::hosts::BuiltinHostLane;
    use crate::projections::{
        BreakWindowView, MainRailItem, MainWindowView, PanelWindowView, SetupHostSignal,
        SetupWindowView,
    };
    use crate::protocol_ts::render_typescript_protocol;
    use crate::types::{
        ClientSurface, ConversationPresentation, ConversationRelation, DelegatedModel, DesktopTask,
        EventPlatform, EventVia, PlatformQuota, ProjectSnapshot, QuotaPhase, QuotaStatus,
        RemainingWindow, RowKind, SignalColor, SnapshotVersion, ToolDescriptor, ToolGroupState,
    };
    use serde::Serialize;
    use std::collections::{BTreeMap, BTreeSet};
    use std::path::PathBuf;

    type ParsedInterfaces = BTreeMap<String, BTreeSet<String>>;
    type ParsedTaggedUnions = BTreeMap<String, BTreeMap<(String, String), BTreeSet<String>>>;

    /// Single-pass strict allowlist parser for our canonical generated `protocol.ts`.
    /// Every non-blank, non-comment line MUST match one of our 3 exact declaration forms:
    ///   1. `export type <Ident> = "<lit>" | ...;` (string-literal union)
    ///   2. `export type <Ident> =\n  | "..."\n  | ...;` OR `export type <Ident> =\n  | { ... };`
    ///   3. `export interface <Ident> {\n  prop?: Type;\n}`
    ///
    /// Any other line (double spaces, single-line interface, parenthesized branch, inline object
    /// type, duplicate declaration/property/discriminator) panics loudly so nothing can slip past.
    fn parse_ts_protocol(ts: &str) -> (ParsedInterfaces, ParsedTaggedUnions) {
        enum Block {
            Interface(String),
            Union { name: String, saw_object: bool, saw_string: bool },
        }
        let is_ident = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
        let is_quoted_lit = |s: &str| {
            s.len() >= 2 && s.starts_with('"') && s.ends_with('"') && !s[1..s.len() - 1].contains('"')
        };

        let mut interfaces: ParsedInterfaces = BTreeMap::new();
        let mut unions: ParsedTaggedUnions = BTreeMap::new();
        let mut seen_types: BTreeSet<String> = BTreeSet::new();
        let mut block: Option<Block> = None;

        for line in ts.lines() {
            let trimmed = line.trim();
            match &mut block {
                None => {
                    if trimmed.is_empty() || trimmed.starts_with("//") {
                        continue;
                    }
                    if let Some(rest) = trimmed.strip_prefix("export interface ") {
                        let name = rest
                            .strip_suffix(" {")
                            .unwrap_or_else(|| panic!("non-canonical export interface: {trimmed}"));
                        assert!(is_ident(name), "invalid interface name: {trimmed}");
                        assert!(
                            interfaces.insert(name.to_owned(), BTreeSet::new()).is_none(),
                            "duplicate export interface (declaration merging forbidden): {name}"
                        );
                        block = Some(Block::Interface(name.to_owned()));
                    } else if let Some(rest) = trimmed.strip_prefix("export type ") {
                        let (name_raw, rhs_raw) = rest
                            .split_once('=')
                            .unwrap_or_else(|| panic!("unparseable export type: {trimmed}"));
                        let name = name_raw.trim();
                        let rhs = rhs_raw.trim();
                        assert!(is_ident(name), "invalid type name: {trimmed}");
                        assert!(seen_types.insert(name.to_owned()), "duplicate export type: {name}");
                        if rhs.is_empty() {
                            block = Some(Block::Union {
                                name: name.to_owned(),
                                saw_object: false,
                                saw_string: false,
                            });
                        } else {
                            let body = rhs
                                .strip_suffix(';')
                                .unwrap_or_else(|| panic!("inline export type missing `;`: {trimmed}"));
                            for part in body.split('|') {
                                assert!(
                                    is_quoted_lit(part.trim()),
                                    "inline export type {name} must only contain string literals: {trimmed}"
                                );
                            }
                        }
                    } else {
                        panic!("unexpected top-level line in protocol.ts: {trimmed}");
                    }
                }
                Some(Block::Interface(iface)) => {
                    if trimmed == "}" {
                        block = None;
                        continue;
                    }
                    if trimmed.is_empty() || trimmed.starts_with("//") {
                        continue;
                    }
                    assert!(
                        trimmed.ends_with(';')
                            && trimmed.matches(';').count() == 1
                            && trimmed.matches(':').count() == 1
                            && !trimmed.contains(','),
                        "protocol.ts interface {iface} has unexpected multi-field or unparseable line: {trimmed}"
                    );
                    let (lhs, _) = trimmed
                        .split_once(':')
                        .unwrap_or_else(|| panic!("unparseable interface property in {iface}: {trimmed}"));
                    let prop = lhs
                        .trim()
                        .strip_prefix("readonly ")
                        .unwrap_or(lhs.trim())
                        .trim_end_matches('?')
                        .trim();
                    assert!(is_ident(prop), "invalid property name `{prop}` in interface {iface}");
                    assert!(
                        interfaces
                            .get_mut(iface)
                            .expect("interface exists")
                            .insert(prop.to_owned()),
                        "duplicate property `{prop}` in interface {iface}"
                    );
                }
                Some(Block::Union { name, saw_object, saw_string }) => {
                    assert!(!trimmed.is_empty(), "unexpected blank line inside export type {name}");
                    let ends_union = trimmed.ends_with(';');
                    let branch = trimmed
                        .strip_prefix('|')
                        .unwrap_or_else(|| panic!("unexpected non-branch line in export type {name}: {trimmed}"))
                        .trim_end_matches(';')
                        .trim();
                    if is_quoted_lit(branch) {
                        assert!(!*saw_object, "mixed string/object branches in export type {name}: {trimmed}");
                        *saw_string = true;
                    } else {
                        assert!(!*saw_string, "mixed string/object branches in export type {name}: {trimmed}");
                        let inner = branch
                            .strip_prefix('{')
                            .and_then(|s| s.strip_suffix('}'))
                            .unwrap_or_else(|| {
                                panic!("unrecognized or parenthesized branch in export type {name}: {trimmed}")
                            });
                        *saw_object = true;
                        let mut keys = BTreeSet::new();
                        let mut tag: Option<(String, String)> = None;
                        for raw_field in inner.split(';') {
                            let field = raw_field.trim();
                            if field.is_empty() {
                                continue;
                            }
                            let (lhs, rhs) = field.split_once(':').unwrap_or_else(|| {
                                panic!("unparseable tagged union field in {name}: {field}")
                            });
                            assert!(
                                !rhs.contains(':') && !rhs.contains(','),
                                "protocol.ts tagged union {name} has unexpected multi-field entry: {field}"
                            );
                            let prop = lhs.trim().trim_end_matches('?').trim().to_owned();
                            let val = rhs.trim();
                            if (prop == "kind" || prop == "code")
                                && let Some(lit) = val.strip_prefix('"').and_then(|s| s.strip_suffix('"'))
                            {
                                tag = Some((prop.clone(), lit.to_owned()));
                            }
                            assert!(
                                keys.insert(prop.clone()),
                                "duplicate property `{prop}` in tagged union {name}: {branch}"
                            );
                        }
                        let tag_key = tag.unwrap_or_else(|| {
                            panic!("tagged union branch in {name} missing literal discriminator: {branch}")
                        });
                        assert!(
                            unions
                                .entry(name.clone())
                                .or_default()
                                .insert(tag_key.clone(), keys)
                                .is_none(),
                            "duplicate discriminator {:?} in tagged union {name}",
                            tag_key
                        );
                    }
                    if ends_union {
                        block = None;
                    }
                }
            }
        }
        assert!(block.is_none(), "unterminated declaration in protocol.ts");
        (interfaces, unions)
    }

    fn assert_struct_matches_ts<T: Serialize>(
        interfaces: &BTreeMap<String, BTreeSet<String>>,
        ts_name: &str,
        sample: &T,
    ) {
        let val = serde_json::to_value(sample).expect("serialize wire struct");
        let rust_keys: BTreeSet<String> = val
            .as_object()
            .expect("wire struct must serialize as JSON object")
            .keys()
            .cloned()
            .collect();
        let ts_keys = interfaces
            .get(ts_name)
            .unwrap_or_else(|| panic!("protocol.ts missing interface {ts_name}"));
        assert_eq!(
            &rust_keys, ts_keys,
            "Rust struct fields drifted from protocol.ts interface {ts_name}"
        );
    }

    fn assert_tagged_union_matches_ts<T: Serialize>(
        unions: &BTreeMap<String, BTreeMap<(String, String), BTreeSet<String>>>,
        union_name: &str,
        tag_field: &str,
        variants: &[T],
    ) {
        let ts_branches = unions
            .get(union_name)
            .unwrap_or_else(|| panic!("protocol.ts missing tagged union {union_name}"));
        let mut seen = BTreeSet::new();
        for variant in variants {
            let val = serde_json::to_value(variant).expect("serialize tagged variant");
            let obj = val
                .as_object()
                .expect("tagged variant must serialize as JSON object");
            let tag_val = obj
                .get(tag_field)
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| panic!("variant missing discriminator `{tag_field}`"))
                .to_owned();
            let rust_keys: BTreeSet<String> = obj.keys().cloned().collect();
            let key = (tag_field.to_owned(), tag_val.clone());
            let ts_keys = ts_branches.get(&key).unwrap_or_else(|| {
                panic!("protocol.ts union {union_name} missing branch {tag_field}=\"{tag_val}\"")
            });
            assert_eq!(
                &rust_keys, ts_keys,
                "tagged union {union_name} branch {tag_field}=\"{tag_val}\" drifted from protocol.ts"
            );
            seen.insert(key);
        }
        assert_eq!(
            seen.len(),
            ts_branches.len(),
            "tagged union {union_name} variant count mismatch between Rust and protocol.ts"
        );
    }

    #[test]
    fn generated_typescript_protocol_is_in_sync_and_matches_serde_strings() {
        let rendered = render_typescript_protocol();
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let ts_path = manifest_dir
            .parent()
            .expect("crates/")
            .parent()
            .expect("repo root")
            .join("apps/desktop/src/generated/protocol.ts");
        let on_disk = std::fs::read_to_string(&ts_path).expect("protocol.ts exists");
        assert_eq!(on_disk, rendered, "apps/desktop/src/generated/protocol.ts drifted from protocol_ts.rs");

        // Verify every serde-serialized enum token exists verbatim in the TS contract.
        let tokens: Vec<String> = vec![
            serde_json::to_string(&BuiltinHostLane::Claude).unwrap(),
            serde_json::to_string(&BuiltinHostLane::Codex).unwrap(),
            serde_json::to_string(&BuiltinHostLane::GrokBuild).unwrap(),
            serde_json::to_string(&BuiltinHostLane::Antigravity).unwrap(),
            serde_json::to_string(&SignalColor::Green).unwrap(),
            serde_json::to_string(&SignalColor::Yellow).unwrap(),
            serde_json::to_string(&SignalColor::Red).unwrap(),
            serde_json::to_string(&EventPlatform::Macos).unwrap(),
            serde_json::to_string(&EventPlatform::Windows).unwrap(),
            serde_json::to_string(&EventVia::Hook).unwrap(),
            serde_json::to_string(&EventVia::Watcher).unwrap(),
            serde_json::to_string(&EventVia::Metadata).unwrap(),
            serde_json::to_string(&EventVia::Desktop).unwrap(),
            serde_json::to_string(&EventVia::Connector).unwrap(),
            serde_json::to_string(&ClientSurface::Terminal).unwrap(),
            serde_json::to_string(&ClientSurface::Desktop).unwrap(),
            serde_json::to_string(&ClientSurface::Unknown).unwrap(),
            serde_json::to_string(&RowKind::Session).unwrap(),
            serde_json::to_string(&RowKind::HostPresence).unwrap(),
            serde_json::to_string(&RowKind::ProjectPresence).unwrap(),
            serde_json::to_string(&ConversationRelation::SideSession).unwrap(),
            serde_json::to_string(&ConversationRelation::Fork).unwrap(),
            serde_json::to_string(&ConversationRelation::Handoff).unwrap(),
            serde_json::to_string(&ConversationRelation::Branch).unwrap(),
            serde_json::to_string(&QuotaStatus::Unknown).unwrap(),
            serde_json::to_string(&QuotaStatus::Normal).unwrap(),
            serde_json::to_string(&QuotaStatus::QuotaLimited).unwrap(),
            serde_json::to_string(&QuotaStatus::QuotaBlocked).unwrap(),
            serde_json::to_string(&QuotaPhase::QuotaMuted).unwrap(),
            serde_json::to_string(&QuotaPhase::QuotaRecovered).unwrap(),
            serde_json::to_string(&FailureStage::Runtime).unwrap(),
            serde_json::to_string(&FailureStage::Process).unwrap(),
            serde_json::to_string(&FailureStage::Lifecycle).unwrap(),
            serde_json::to_string(&FailureStage::Delivery).unwrap(),
            serde_json::to_string(&FailureStage::Publisher).unwrap(),
            serde_json::to_string(&FailureCause::Failed).unwrap(),
            serde_json::to_string(&FailureCause::Timeout).unwrap(),
            serde_json::to_string(&FailureCause::Incomplete).unwrap(),
            serde_json::to_string(&SampleCoverage::Complete).unwrap(),
            serde_json::to_string(&SampleCoverage::Partial).unwrap(),
            serde_json::to_string(&SampleCoverage::Failed).unwrap(),
            serde_json::to_string(&CapacitySubReason::MissedTasks).unwrap(),
            serde_json::to_string(&CapacitySubReason::ReplayBookFull).unwrap(),
            serde_json::to_string(&CapacitySubReason::BackgroundEvidenceFull).unwrap(),
            serde_json::to_string(&CapacitySubReason::IncompleteBackgroundSession).unwrap(),
            serde_json::to_string(&CapacitySubReason::ProcessSwitchLimit).unwrap(),
            serde_json::to_string(&CapacitySubReason::SessionOverflowOrStalePendingTurn).unwrap(),
            serde_json::to_string(&DurationBucket::Under1s).unwrap(),
            serde_json::to_string(&DurationBucket::From1To5s).unwrap(),
            serde_json::to_string(&DurationBucket::From5To12s).unwrap(),
            serde_json::to_string(&DurationBucket::From12To60s).unwrap(),
            serde_json::to_string(&DurationBucket::Over60s).unwrap(),
            serde_json::to_string(&CountBucket::Zero).unwrap(),
            serde_json::to_string(&CountBucket::From1To5).unwrap(),
            serde_json::to_string(&CountBucket::From6To25).unwrap(),
            serde_json::to_string(&CountBucket::From26To100).unwrap(),
            serde_json::to_string(&CountBucket::Over100).unwrap(),
            serde_json::to_string(&RelativeAgeBucket::JustNow).unwrap(),
            serde_json::to_string(&RelativeAgeBucket::Under1m).unwrap(),
            serde_json::to_string(&RelativeAgeBucket::From1To5m).unwrap(),
            serde_json::to_string(&RelativeAgeBucket::From5To15m).unwrap(),
            serde_json::to_string(&RelativeAgeBucket::From15To30m).unwrap(),
            serde_json::to_string(&DiagnosticHint::None).unwrap(),
            serde_json::to_string(&DiagnosticHint::WaitInitialSamples).unwrap(),
            serde_json::to_string(&DiagnosticHint::CheckHostPermissions).unwrap(),
            serde_json::to_string(&DiagnosticHint::ReduceActiveSessions).unwrap(),
            serde_json::to_string(&DiagnosticHint::RestartDesktopEngine).unwrap(),
        ];
        for tok in tokens {
            assert!(
                rendered.contains(&tok),
                "Generated protocol.ts missing serde variant token {tok}"
            );
        }

        // Verify EVERY exported Rust wire struct and tagged union's exact serialized field set
        // matches `protocol.ts` using our strict single-pass allowlist parser (zero extra crates).
        let (interfaces, unions) = parse_ts_protocol(rendered);
        let version = SnapshotVersion {
            engine_epoch: "epoch-1".to_owned(),
            revision: 1,
            revocation_epoch: 1,
        };
        let failure = CollectorFailure {
            stage: FailureStage::Lifecycle,
            cause: FailureCause::Timeout,
        };
        let issue = MonitoringIssue::CollectorError {
            source: MonitorSource::HostPoll {
                lane: BuiltinHostLane::Claude,
            },
            failure,
        };
        let transition = RedactedTransition {
            age: RelativeAgeBucket::JustNow,
            issues: vec![issue.clone()],
            capacity_sub_reasons: vec![CapacitySubReason::MissedTasks],
            sample_duration: Some(DurationBucket::Under1s),
        };
        let diagnostics = RedactedDiagnostics {
            schema_version: 1,
            engine_available: true,
            server_ready: true,
            monitoring_ready: true,
            enabled_capability_categories: vec!["claude".to_owned()],
            active_issues: vec![issue.clone()],
            capacity_sub_reasons: vec![CapacitySubReason::MissedTasks],
            live_task_bucket: CountBucket::From1To5,
            recent_transitions: vec![transition.clone()],
            next_step: DiagnosticHint::None,
        };
        let delegated_model = DelegatedModel {
            agent: "codex-desktop".to_owned(),
            model: "gpt".to_owned(),
        };
        let presentation = ConversationPresentation {
            id: "conv-1".to_owned(),
            title: Some("Title".to_owned()),
            parent_id: Some("parent-1".to_owned()),
            parent_title: Some("Parent".to_owned()),
            relation: Some(ConversationRelation::Branch),
        };
        let tool_desc = ToolDescriptor {
            id: "claude-code".to_owned(),
            display_name: "Claude Code".to_owned(),
            short_label: "Claude".to_owned(),
            rail_label: "Claude".to_owned(),
            delegation_label: "Claude".to_owned(),
            thread_kind: "session".to_owned(),
            aliases: vec!["claude".to_owned()],
            capabilities: vec!["delegation".to_owned()],
        };
        let rem_window = RemainingWindow {
            key: "five_hour".to_owned(),
            remaining_percent: 80.0,
            reset_at: Some(1_780_000_000),
        };
        let quota = PlatformQuota {
            platform: "claude-code".to_owned(),
            status: QuotaStatus::Normal,
            windows: vec![rem_window.clone()],
            blocked: Some(false),
            additional_limited: Some(false),
        };
        let tool_state = ToolGroupState {
            agent: "claude-code".to_owned(),
            dismissed: Some(false),
            quota_phase: Some(QuotaPhase::QuotaRecovered),
        };
        let task = DesktopTask {
            row_kind: RowKind::Session,
            opaque_jump_handle: "h".repeat(64),
            group_label: Some("Claude Code".to_owned()),
            conversation: Some(presentation.clone()),
            task_id: "task-1".to_owned(),
            project_id: "proj-1".to_owned(),
            agent: "claude-code".to_owned(),
            source: EventVia::Hook,
            platform: EventPlatform::Macos,
            current_status: "running".to_owned(),
            current_color: SignalColor::Green,
            last_message: "Running".to_owned(),
            diagnostic_code: Some("access_unavailable".to_owned()),
            cwd: Some("/tmp/proj".to_owned()),
            terminal_tty: Some("ttys001".to_owned()),
            client_surface: Some(ClientSurface::Terminal),
            reply_origin_surface: Some(ClientSurface::Terminal),
            reply_origin_tty: Some("ttys001".to_owned()),
            completion_id: Some("c".repeat(64)),
            generation: "g".repeat(32),
            delegated_agents: Some(vec!["codex-desktop".to_owned()]),
            delegated_models: Some(vec![delegated_model.clone()]),
            updated_at: "2026-06-01T00:00:00.000Z".to_owned(),
        };
        let project = ProjectSnapshot {
            project_id: "proj-1".to_owned(),
            project_name: "Proj".to_owned(),
            repo_path: Some("/tmp/proj".to_owned()),
            current_status: "running".to_owned(),
            current_color: SignalColor::Green,
            last_message: "Running".to_owned(),
            updated_at: "2026-06-01T00:00:00.000Z".to_owned(),
            tasks: vec![task.clone()],
        };
        let main_view = MainWindowView {
            version: version.clone(),
            global_color: SignalColor::Green,
            active_colors: vec![SignalColor::Green],
            monitoring_issues: vec![issue.clone()],
            monitoring_incomplete: false,
            monitoring_ready: true,
            attention_project_count: 0,
            red_count: 0,
            yellow_count: 0,
            green_count: 1,
            running_count: 1,
            approval_count: 0,
            completed_count: 0,
            rail_items: vec![MainRailItem::Attention {
                label: "Claude".to_owned(),
                count: 1,
            }],
            rail_recovered_blue: false,
            has_active_attention: false,
            red_issue_keys: vec!["monitoring".to_owned()],
        };
        let panel_view = PanelWindowView {
            version: version.clone(),
            tools: vec![tool_desc.clone()],
            projects: vec![project.clone()],
            quotas: vec![quota.clone()],
            tool_states: vec![tool_state.clone()],
            global_color: SignalColor::Green,
            monitoring_issues: vec![issue.clone()],
        };
        let host_signal = SetupHostSignal {
            lane: BuiltinHostLane::Claude,
            ready: true,
            observed: true,
            active_count: 1,
            attention_count: 0,
            color: Some(SignalColor::Green),
            degraded: false,
        };
        let setup_view = SetupWindowView {
            version: version.clone(),
            tools: vec![tool_desc.clone()],
            monitoring_issues: vec![issue.clone()],
            server_ready: true,
            monitoring_ready: true,
            global_color: SignalColor::Green,
            host_signals: vec![host_signal.clone()],
        };
        let break_view = BreakWindowView {
            version: version.clone(),
            global_color: SignalColor::Green,
            has_pending_attention: false,
            all_green_running: true,
            has_active_tool: true,
        };

        assert_struct_matches_ts(&interfaces, "SnapshotVersion", &version);
        assert_struct_matches_ts(&interfaces, "CollectorFailure", &failure);
        assert_struct_matches_ts(&interfaces, "RedactedTransition", &transition);
        assert_struct_matches_ts(&interfaces, "RedactedDiagnostics", &diagnostics);
        assert_struct_matches_ts(&interfaces, "DelegatedModel", &delegated_model);
        assert_struct_matches_ts(&interfaces, "ConversationPresentation", &presentation);
        assert_struct_matches_ts(&interfaces, "ToolDescriptor", &tool_desc);
        assert_struct_matches_ts(&interfaces, "RemainingWindow", &rem_window);
        assert_struct_matches_ts(&interfaces, "PlatformQuota", &quota);
        assert_struct_matches_ts(&interfaces, "ToolGroupState", &tool_state);
        assert_struct_matches_ts(&interfaces, "DesktopTask", &task);
        assert_struct_matches_ts(&interfaces, "ProjectSnapshot", &project);
        assert_struct_matches_ts(&interfaces, "MainWindowView", &main_view);
        assert_struct_matches_ts(&interfaces, "PanelWindowView", &panel_view);
        assert_struct_matches_ts(&interfaces, "SetupHostSignal", &host_signal);
        assert_struct_matches_ts(&interfaces, "SetupWindowView", &setup_view);
        assert_struct_matches_ts(&interfaces, "BreakWindowView", &break_view);
        assert_eq!(
            interfaces.len(),
            17,
            "Every export interface in protocol.ts must be covered by Rust serde field checks"
        );

        assert_eq!(
            unions.len(),
            3,
            "Every tagged union in protocol.ts must be covered by branch-exact field checks"
        );
        assert_tagged_union_matches_ts(
            &unions,
            "MonitorSource",
            "kind",
            &[
                MonitorSource::HostPoll {
                    lane: BuiltinHostLane::Claude,
                },
                MonitorSource::AntigravityAttention,
                MonitorSource::ExternalCollector {
                    lane: "windows".to_owned(),
                },
            ],
        );
        assert_tagged_union_matches_ts(
            &unions,
            "MonitoringIssue",
            "code",
            &[
                MonitoringIssue::CapacityLimit,
                MonitoringIssue::AwaitingSample {
                    source: MonitorSource::AntigravityAttention,
                },
                MonitoringIssue::CollectorStalled {
                    source: MonitorSource::AntigravityAttention,
                },
                issue,
            ],
        );
        assert_tagged_union_matches_ts(
            &unions,
            "MainRailItem",
            "kind",
            &[
                MainRailItem::Attention {
                    label: "Claude".to_owned(),
                    count: 1,
                },
                MainRailItem::QuotaRecovered {
                    label: "Claude".to_owned(),
                },
                MainRailItem::QuotaBlocked {
                    label: "Claude".to_owned(),
                },
                MainRailItem::QuotaLimited {
                    label: "Claude".to_owned(),
                },
                MainRailItem::QuotaPercent {
                    label: "Claude".to_owned(),
                    percent: "80%".to_owned(),
                },
            ],
        );

        // Negative controls: any non-canonical top-level syntax, double-spaced declaration,
        // single-line interface, inline object union, parenthesized branch, comma-separated
        // fields, or duplicate interface/discriminant MUST fail loudly.
        for bad_ts in [
            "export interface Bad {\n  revision: number, extra: string;\n}\n",
            "export interface SingleLine { extra: string }\n",
            "export  interface DesktopTask {\n  extra: string;\n}\n",
            "export interface Dup {\n  a: number;\n}\nexport interface Dup {\n  b: number;\n}\n",
            "export type BadUnion =\n  | { kind: \"host_poll\"; lane: BuiltinHostLane, extra: string };\n",
            "export type ParenUnion =\n  | ({ kind: \"new_source\" });\n",
            "export type InlineObj = ({ kind: \"same\"; a: number }) | { kind: \"same\"; b: string };\n",
            "export type DupUnion =\n  | { kind: \"same\"; a: number }\n  | { kind: \"same\"; b: string };\n",
        ] {
            assert!(
                std::panic::catch_unwind(|| parse_ts_protocol(bad_ts)).is_err(),
                "expected parse_ts_protocol to reject: {bad_ts}"
            );
        }
    }

    #[test]
    fn monitor_health_no_false_green_first_failure_red_and_single_wake_grace() {
        let mut health = MonitorHealth::new();
        let claude = MonitorSource::HostPoll {
            lane: BuiltinHostLane::Claude,
        };
        let ag_attn = MonitorSource::AntigravityAttention;
        let t0 = 1_000_000;
        health.set_expected_sources(BTreeSet::from([claude.clone(), ag_attn.clone()]), t0);

        // Startup: awaiting_sample (NOT ready, NOT red gap).
        let issues = health.issues(&[], t0);
        assert_eq!(issues.len(), 2);
        assert!(issues.iter().all(|i| matches!(i, MonitoringIssue::AwaitingSample { .. })));
        assert!(!health.is_monitoring_ready(&[], t0));
        assert!(!health.has_red_gap(&[], t0));

        // Initial sample timeout -> stalled (red gap).
        let t_init_stale = t0 + DEFAULT_INITIAL_SAMPLE_TIMEOUT_MS + 1;
        assert!(health.has_red_gap(&[], t_init_stale));

        // Complete samples establish ready state.
        health.observe_report(
            SampleReport {
                source: claude.clone(),
                run: 1,
                seq: 1,
                coverage: SampleCoverage::Complete,
                failure: None,
            },
            t0 + 1_000,
        );
        health.observe_report(
            SampleReport {
                source: ag_attn.clone(),
                run: 1,
                seq: 1,
                coverage: SampleCoverage::Complete,
                failure: None,
            },
            t0 + 1_000,
        );
        assert!(health.is_monitoring_ready(&[], t0 + 1_000));

        // Duplicate (run, seq) MUST NOT refresh heartbeat during normal awake operation.
        let t_dup = t0 + 1_000 + 50_000;
        assert!(!health.observe_report(
            SampleReport {
                source: claude.clone(),
                run: 1,
                seq: 1,
                coverage: SampleCoverage::Complete,
                failure: None,
            },
            t_dup,
        ));
        // If the duplicate had refreshed heartbeat to t_dup, t0 + 1_000 + 180_001 would still be healthy.
        assert!(health.has_red_gap(&[], t0 + 1_000 + DEFAULT_STALE_THRESHOLD_MS + 1));

        // First Partial sample turns red immediately.
        health.observe_report(
            SampleReport {
                source: ag_attn.clone(),
                run: 1,
                seq: 2,
                coverage: SampleCoverage::Partial,
                failure: Some(CollectorFailure {
                    stage: FailureStage::Lifecycle,
                    cause: FailureCause::Incomplete,
                }),
            },
            t0 + 2_000,
        );
        assert!(health.has_red_gap(&[], t0 + 2_000));

        // Stale (older run/seq) cannot clear the Partial error.
        assert!(!health.observe_report(
            SampleReport {
                source: ag_attn.clone(),
                run: 1,
                seq: 2,
                coverage: SampleCoverage::Complete,
                failure: None,
            },
            t0 + 3_000,
        ));
        assert!(health.has_red_gap(&[], t0 + 3_000));

        // Single wake grace: jump >= 60s grants 75s once, never renews infinitely.
        let mut wake_health = MonitorHealth::new();
        wake_health.set_expected_sources(BTreeSet::from([claude.clone()]), t0);
        wake_health.observe_report(
            SampleReport {
                source: claude.clone(),
                run: 1,
                seq: 1,
                coverage: SampleCoverage::Complete,
                failure: None,
            },
            t0 + 1_000,
        );
        // Sleep for 5 minutes -> wake at t0 + 301_000.
        let t_wake = t0 + 1_000 + DEFAULT_STALE_THRESHOLD_MS + WAKE_GAP_MS + 60_000;
        assert!(wake_health.observe_clock(t_wake));
        assert!(wake_health.is_monitoring_ready(&[], t_wake + WAKE_GRACE_MS - 1));
        // Second jump without any new sample must NOT extend grace again.
        let t_wake2 = t_wake + WAKE_GRACE_MS + WAKE_GAP_MS;
        assert!(!wake_health.observe_clock(t_wake2));
        assert!(wake_health.has_red_gap(&[], t_wake2));
    }

    #[test]
    fn diagnostics_ring_bounds_and_offline_summary() {
        let mut ring = DiagnosticsRing::new();
        let t0 = 10_000_000;
        for i in 0..30 {
            ring.record(
                t0 + i * 1_000,
                if i % 2 == 0 {
                    vec![MonitoringIssue::CapacityLimit]
                } else {
                    vec![]
                },
                vec![],
                Some(DurationBucket::from_ms(i * 100)),
            );
        }
        let summary = ring.summary(
            t0 + 30_000,
            true,
            vec!["claude".to_owned()],
            vec![],
            vec![],
            3,
        );
        assert!(summary.engine_available);
        assert!(summary.server_ready);
        assert!(summary.monitoring_ready);
        assert_eq!(summary.live_task_bucket, CountBucket::From1To5);
        assert!(summary.recent_transitions.len() <= MAX_DIAGNOSTIC_TRANSITIONS);

        // Old entries outside 30m window are pruned.
        let later = ring.summary(
            t0 + 30_000 + DIAGNOSTICS_WINDOW_MS + 1_000,
            true,
            vec!["claude".to_owned()],
            vec![],
            vec![],
            0,
        );
        assert!(later.recent_transitions.is_empty());

        let offline = DiagnosticsRing::offline_summary(vec!["claude".to_owned()]);
        assert!(!offline.engine_available);
        assert!(!offline.server_ready);
        assert!(!offline.monitoring_ready);
        assert_eq!(offline.next_step, DiagnosticHint::RestartDesktopEngine);
    }
}

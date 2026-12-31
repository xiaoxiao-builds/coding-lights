use super::engine::{detect_installed_hosts, Engine};
use super::executor::Outcome;
use super::fs_custody::{
    checkout_helper_path, connections, directory, encode, mkdir, random_id, read, rename,
    resolve_checkout_setup_home, stamp, Kind, ANTIGRAVITY_CLI_DISPLAY_FILE, BINARY, CLIENTS,
    CONFLICT, DMG, TTL,
};
use super::preview::{Checked, Confirmations};
use super::{Action, ConnectionCode, ConnectionNotice, Preview, Request, Result, UninstallReport};
use crate::{
    runtime_config as config,
    setup::{self, ManagedHost, SetupState, SetupStatus, CONNECTIONS_FILE},
};
use serde_json::{json, Value};
use std::{
    env, fs,
    os::unix::fs::{symlink, DirBuilderExt, MetadataExt, PermissionsExt},
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};
use ManagedHost::{Antigravity, Claude, Codex, GrokBuild};

struct Fixture {
    engine: Engine,
    gate: Confirmations,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.engine.home);
    }
}

fn write(path: &Path, bytes: &[u8], mode: u32) {
    if path.exists() {
        fs::remove_file(path).unwrap();
    }
    fs::write(path, bytes).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
}

fn foreign() -> Value {
    json!({"type":"command","command":"fixture-observer"})
}

fn mixed() -> Value {
    json!({"hooks":{"Stop":[{"hooks":[foreign()]}]}, "theme":"light"})
}

impl Fixture {
    fn new() -> Self {
        let home = env::temp_dir().canonicalize().unwrap().join(format!("lights-{}", random_id()));
        fs::DirBuilder::new().mode(0o700).create(&home).unwrap();
        let support = home.join("support");
        let compiled = checkout_helper_path().unwrap();
        let (id, bytes) = read(&compiled, Kind::Executable)
            .unwrap()
            .expect("Build the native helper with ./run test");
        if let Ok(expected) = env::var("CODING_LIGHT_NATIVE_HELPER_SHA256") {
            assert!(id.sha256 == expected);
        }
        let source = home.join(BINARY);
        let binding = home.join("native-helper.sha256");
        write(&source, &bytes, 0o500);
        write(&binding, format!("{}\n", id.sha256).as_bytes(), 0o400);
        let engine = Engine {
            home,
            support,
            source,
            approved: id.sha256,
            binding: Some(binding),
            dmg: false,
            interrupt: None,
        };
        Self { engine, gate: Confirmations::default() }
    }

    fn request(&self, action: Action, host: Option<ManagedHost>) -> Request {
        Request { action, host }
    }

    fn seed(&self, host: ManagedHost) {
        let file = self.engine.host_file(host);
        let dir = file.parent().unwrap();
        if host == Antigravity {
            let gemini = dir.parent().unwrap();
            if directory(gemini, false).unwrap().is_none() {
                mkdir(gemini).unwrap();
            }
        }
        if directory(dir, host == Claude).unwrap().is_none() {
            mkdir(dir).unwrap();
        }
        let payload = match host {
            Claude | Codex => mixed(),
            Antigravity => json!({"other-tool": {"Stop": [{"type": "command", "command": "fixture-observer"}]}}),
            GrokBuild => json!({"version": 1, "hooks": {"stop": [{"command": "fixture-observer"}]}}),
        };
        write(&file, &encode(&payload).unwrap(), if host == Claude { 0o600 } else { 0o644 });
        if host != Claude {
            fs::set_permissions(dir, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    fn preview(&self, req: &Request) -> Preview {
        self.engine.preview(&self.gate, req.clone()).unwrap()
    }

    fn check(&self, req: Request) -> Checked {
        let key = self.preview(&req).confirmation_token.expect("valid preview");
        self.engine.confirm(&self.gate, req, key).unwrap()
    }

    fn run(&self, action: Action, host: ManagedHost) -> Result<Outcome> {
        self.engine.execute(self.check(self.request(action, Some(host))), || {
            panic!("unexpected full removal")
        })
    }

    fn uninstall(&self) -> Result<UninstallReport> {
        let stopped = AtomicBool::new(false);
        let checked = self.check(self.request(Action::PrepareUninstall, None));
        let original = CLIENTS.map(|h| self.engine.host_image(h).unwrap());
        let result = self.engine.execute(checked, || {
            assert!(original == CLIENTS.map(|h| self.engine.host_image(h).unwrap()));
            stopped.store(true, Ordering::SeqCst);
        });
        assert!(stopped.load(Ordering::SeqCst));
        Ok(result?.report(self.status()))
    }

    fn status(&self) -> SetupStatus {
        setup::evaluate_setup_at(true, false, &self.engine.support)
    }

    fn settings(&self, host: ManagedHost) -> Value {
        coding_lights_os_lite::private_files::parse_strict_json_object(
            &fs::read(self.engine.host_file(host)).unwrap(),
        )
        .unwrap()
    }

    fn assert_enabled(&self, enabled: &[ManagedHost]) {
        let status = self.status();
        assert_eq!(
            status.state,
            if enabled.is_empty() { SetupState::NeedsSetup } else { SetupState::Ready }
        );
        assert_eq!(status.enabled_hosts, enabled);
        let (id, bytes) =
            read(&self.engine.support.join(CONNECTIONS_FILE), Kind::Private).unwrap().unwrap();
        assert_eq!(id.mode & 0o7777, 0o600);
        assert!(
            coding_lights_os_lite::private_files::parse_strict_json_object(&bytes).unwrap()
                == json!({"schema_version":1, "enabled_hosts":enabled})
        );
    }

    fn assert_foreign(&self, host: ManagedHost) {
        let value = self.settings(host);
        assert!(value["theme"] == "light");
        assert!(value["hooks"]["Stop"][0]["hooks"][0] == foreign());
    }
}

#[test]
fn non_object_host_files_block_connect_and_disconnect_previews() {
    let f = Fixture::new();
    for host in CLIENTS {
        let path = f.engine.host_file(host);
        if host == Antigravity {
            mkdir(path.parent().unwrap().parent().unwrap()).unwrap();
        }
        mkdir(path.parent().unwrap()).unwrap();
        for bytes in [b"[]".as_slice(), b"null", br#""str""#] {
            write(&path, bytes, 0o600);
            for action in [Action::Connect, Action::Disconnect] {
                let preview = f.preview(&f.request(action, Some(host)));
                assert!(!preview.conflicts.is_empty());
                assert!(preview.confirmation_token.is_none());
            }
            assert_eq!(fs::read(&path).unwrap(), bytes);
        }
    }
    assert!(!f.engine.support.exists());
}

#[test]
fn claude_connects_preserves_foreign_hooks_and_isolates_other_hosts() {
    let f = Fixture::new();
    let e = &f.engine;
    f.seed(Claude);
    mkdir(&e.support).unwrap();
    let req = f.request(Action::Connect, Some(Claude));
    let preview = f.preview(&req);
    assert!(!preview.codex_trust_required && preview.hosts[0].third_party_hooks);
    let result = e.execute(f.check(req), || unreachable!()).unwrap();
    assert!(!result.codex_trust_required);
    f.assert_enabled(&[Claude]);
    f.assert_foreign(Claude);
    assert!(e.host_image(Claude).unwrap().managed);
    assert!(stamp(&e.fixed(), Kind::Fixed).unwrap().unwrap().sha256 == e.approved);
    assert!(!e.host_file(Codex).exists());
}

#[test]
fn codex_trust_stays_in_codex_and_disconnect_restores_cleanly() {
    let f = Fixture::new();
    f.seed(Codex);
    let e = &f.engine;
    let req = f.request(Action::Connect, Some(Codex));
    let preview = f.preview(&req);
    assert!(preview.codex_trust_required && preview.hosts[0].third_party_hooks);
    let result = f.run(Action::Connect, Codex).unwrap();
    assert!(result.codex_trust_required);
    f.assert_enabled(&[Codex]);
    f.assert_foreign(Codex);
    assert!(e.host_image(Codex).unwrap().managed);
    assert!(!e.host_file(Claude).exists());
    assert!(!e.home.join(".codex/config.toml").exists());
    f.run(Action::Disconnect, Codex).unwrap();
    f.assert_foreign(Codex);
    assert!(!e.host_image(Codex).unwrap().managed);
    f.assert_enabled(&[]);
    assert!(!e.fixed().exists());
}

#[test]
fn repeated_connect_and_independent_disconnect_share_one_verified_helper() {
    let f = Fixture::new();
    let e = &f.engine;
    f.seed(Claude);
    f.run(Action::Connect, Codex).unwrap();
    let helper = stamp(&e.fixed(), Kind::Fixed).unwrap();
    f.run(Action::Connect, Codex).unwrap();
    f.run(Action::Connect, Claude).unwrap();
    let previous = e.host_image(Claude).unwrap();
    f.run(Action::Connect, Claude).unwrap();
    assert!(e.host_image(Claude).unwrap() == previous);
    f.assert_enabled(&[Claude, Codex]);
    assert!(f.run(Action::Disconnect, Claude).unwrap().manual.is_empty());
    assert!(!e.host_image(Claude).unwrap().managed);
    f.assert_foreign(Claude);
    f.assert_enabled(&[Codex]);
    assert!(e.host_image(Codex).unwrap().managed);
    assert!(stamp(&e.fixed(), Kind::Fixed).unwrap() == helper);
    assert!(f.run(Action::Disconnect, Codex).unwrap().manual.is_empty());
    assert!(!e.host_file(Codex).exists() && !e.fixed().exists());
    f.assert_enabled(&[]);
}

#[test]
fn confirmation_is_single_use_time_limited_and_binds_file_identity_and_intent() {
    let f = Fixture::new();
    let e = &f.engine;
    f.seed(Codex);
    let req = f.request(Action::Connect, Some(Codex));
    let key = || f.preview(&req).confirmation_token.unwrap();
    let confirm = |r, k| e.confirm(&f.gate, r, k);
    assert!(confirm(req.clone(), String::new()).is_err());
    assert!(confirm(f.request(Action::Disconnect, Some(Codex)), key()).is_err());
    assert!(confirm(f.request(Action::PrepareUninstall, None), key()).is_err());
    let expired = key();
    f.gate.0.lock().unwrap().as_mut().unwrap().created -= TTL;
    assert!(confirm(req.clone(), expired).is_err());
    let old = key();
    let file = e.host_file(Codex);
    write(&file, b"{}", 0o600);
    assert!(confirm(req.clone(), old).is_err());
    assert!(!e.support.exists() && fs::read(file).unwrap() == b"{}");
    let once = key();
    assert!(confirm(req.clone(), once.clone()).is_ok());
    assert!(confirm(req.clone(), once).is_err());
    assert!(!e.support.exists());
    mkdir(&e.support).unwrap();
    let k = key();
    let p = e.support.join(CONNECTIONS_FILE);
    write(&p, &connections(vec![]).unwrap(), 0o600);
    assert!(confirm(req.clone(), k).is_err());
    assert!(!e.journal().exists());
    let k = key();
    write(&e.source, b"changed", 0o500);
    assert!(confirm(req, k).is_err());
    assert!(!e.journal().exists());
}

#[test]
fn unsafe_settings_support_and_bindings_fail_without_publish() {
    let f = Fixture::new();
    let e = &f.engine;
    let req = f.request(Action::Connect, Some(Claude));
    let blocked = || assert!(e.preview(&f.gate, req.clone()).is_err());
    f.seed(Claude);
    let file = e.host_file(Claude);
    let link = e.home.join("linked");
    fs::hard_link(&file, &link).unwrap();
    blocked();
    fs::remove_file(link).unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
    blocked();
    fs::remove_file(&file).unwrap();
    symlink(&e.source, &file).unwrap();
    blocked();
    fs::remove_file(&file).unwrap();
    symlink(&e.home, &e.support).unwrap();
    blocked();
    fs::remove_file(&e.support).unwrap();
    mkdir(&e.support).unwrap();
    fs::set_permissions(&e.support, fs::Permissions::from_mode(0o755)).unwrap();
    blocked();
    fs::set_permissions(&e.support, fs::Permissions::from_mode(0o700)).unwrap();
    write(e.binding.as_ref().unwrap(), format!("{}\n", "0".repeat(64)).as_bytes(), 0o400);
    blocked();
    assert!(!e.journal().exists());
}

#[test]
fn disk_image_refuses_even_previously_confirmed_changes() {
    let mut f = Fixture::new();
    for (action, host) in [
        (Action::Connect, Some(Codex)),
        (Action::Repair, Some(Claude)),
        (Action::Disconnect, Some(Claude)),
        (Action::PrepareUninstall, None),
    ] {
        let request = f.request(action, host);
        let checked = f.check(request.clone());
        let key = f.preview(&request).confirmation_token.unwrap();
        f.engine.dmg = true;
        assert!(matches!(f.engine.confirm(&f.gate, request, key), Err(DMG)));
        assert!(matches!(f.engine.execute(checked, || unreachable!()), Err(DMG)));
        f.engine.dmg = false;
        assert!(!f.engine.support.exists() && !f.engine.host_file(Codex).exists());
    }
}

#[test]
fn failure_after_authorization_restores_original_settings_and_exchanged_inode() {
    let mut f = Fixture::new();
    f.seed(Claude);
    f.run(Action::Connect, Codex).unwrap();
    let e = &mut f.engine;
    let backup = |engine: &Engine| {
        (
            stamp(&engine.fixed(), Kind::Fixed).unwrap(),
            stamp(&engine.support.join(CONNECTIONS_FILE), Kind::Private).unwrap(),
            engine.host_image(Claude).unwrap(),
        )
    };
    // Only the verified source executes. The old inode is opaque rollback data.
    write(&e.fixed(), b"previous helper image", 0o500);
    let before = backup(e);
    e.interrupt = Some(|_, phase| {
        if phase == "authorized" {
            Err(ConnectionCode::OperationInterrupted)
        } else {
            Ok(())
        }
    });
    let req = f.request(Action::Connect, Some(Claude));
    assert!(matches!(
        f.engine.execute(f.check(req), || unreachable!()),
        Err(ConnectionCode::OperationInterrupted)
    ));
    assert!(backup(&f.engine) == before);
    f.assert_enabled(&[Codex]);
    assert!(!f.engine.journal().join("active").exists());
}

#[test]
fn failed_verification_with_independent_save_retains_receipt_and_never_clobbers() {
    let mut f = Fixture::new();
    f.engine.interrupt = Some(|e, phase| {
        if phase == "installed" {
            write(&e.host_file(Claude), &encode(&mixed())?, 0o600);
        }
        Ok(())
    });
    assert!(matches!(f.run(Action::Connect, Claude), Err(CONFLICT)));
    let e = &f.engine;
    assert!(f.settings(Claude) == mixed());
    assert!(e.journal().join("active/claude").is_file());
    assert!(!e.support.join(CONNECTIONS_FILE).exists());
    assert!(matches!(f.run(Action::Repair, Claude), Err(CONFLICT)));
    assert!(f.settings(Claude) == mixed());
    assert!(e.journal().join("active/claude").is_file());
    let report = f.uninstall().unwrap();
    assert!(report.safe_to_trash && !e.journal().join("active").exists());
    assert!(f.settings(Claude) == mixed());
    f.assert_enabled(&[]);
}

#[test]
fn rollback_of_first_connect_restores_absence() {
    let mut f = Fixture::new();
    f.engine.interrupt = Some(|_, phase| {
        if phase == "verified" {
            Err(ConnectionCode::OperationInterrupted)
        } else {
            Ok(())
        }
    });
    assert!(matches!(
        f.run(Action::Connect, Claude),
        Err(ConnectionCode::OperationInterrupted)
    ));
    let e = &f.engine;
    assert!(!e.host_file(Claude).exists() && !e.fixed().exists());
    assert!(!e.support.join(CONNECTIONS_FILE).exists());
    f.engine.interrupt = None;
    f.run(Action::Repair, Claude).unwrap();
    f.assert_enabled(&[Claude]);
}

#[test]
fn uninstall_is_repeatable_preserves_later_edits_and_skips_unowned_files() {
    let f = Fixture::new();
    f.seed(Claude);
    for host in CLIENTS {
        f.run(Action::Connect, host).unwrap();
    }
    let e = &f.engine;
    let mut edited = f.settings(Codex);
    edited["hooks"]["Stop"][0]["hooks"].as_array_mut().unwrap().push(foreign());
    write(&e.host_file(Codex), &encode(&edited).unwrap(), 0o600);
    let report = f.uninstall().unwrap();
    assert!(report.safe_to_trash && report.helper_removed);
    assert_eq!(report.cleaned_hosts, CLIENTS);
    assert!(!e.fixed().exists());
    f.assert_foreign(Claude);
    assert!(f.settings(Codex)["hooks"]["Stop"][0]["hooks"][0] == foreign());
    f.assert_enabled(&[]);
    let before = CLIENTS.map(|h| e.host_image(h).unwrap());
    let again = f.uninstall().unwrap();
    assert!(again.safe_to_trash && again.cleaned_hosts.is_empty());
    assert!(before == CLIENTS.map(|h| e.host_image(h).unwrap()));
}

#[test]
fn interrupted_uninstall_remains_disconnected_and_resumes_only_remaining_host() {
    let mut f = Fixture::new();
    for h in CLIENTS {
        f.run(Action::Connect, h).unwrap();
    }
    f.engine.interrupt = Some(|_, phase| {
        if phase == "claude" {
            Err(ConnectionCode::OperationInterrupted)
        } else {
            Ok(())
        }
    });
    assert!(matches!(f.uninstall(), Err(ConnectionCode::OperationInterrupted)));
    f.assert_enabled(&[]);
    assert!(
        !f.engine.host_image(Claude).unwrap().managed && f.engine.host_image(Codex).unwrap().managed
    );
    assert!(f.engine.fixed().exists());
    f.engine.interrupt = None;
    let report = f.uninstall().unwrap();
    assert!(report.safe_to_trash && report.helper_removed);
    assert_eq!(report.cleaned_hosts, vec![Codex, Antigravity, GrokBuild]);
    f.assert_enabled(&[]);
}

#[test]
fn checkout_honors_explicit_authorization_and_does_not_resume_after_removal() {
    let f = Fixture::new();
    let status = || setup::evaluate_setup_at(false, false, &f.engine.support);
    assert_eq!(status(), SetupStatus::dev_ready());
    f.run(Action::Connect, Codex).unwrap();
    assert!(
        !status().bundled_app && status().allows_lane("codex") && !status().allows_lane("claude")
    );
    assert!(f.uninstall().unwrap().safe_to_trash);
    assert!(status().host_access_policy().is_none());
}

#[test]
fn interrupted_install_before_commit_can_be_recovered_only_after_fresh_preview() {
    let f = Fixture::new();
    f.seed(Claude);
    let e = &f.engine;
    let original = e.host_image(Claude).unwrap();
    f.run(Action::Connect, Claude).unwrap();
    // Recreate the crash boundary immediately before the journal commit.
    rename(&e.journal().join("1"), &e.journal().join("active"), libc::RENAME_EXCL).unwrap();
    let req = f.request(Action::Repair, Some(Claude));
    let checked = f.check(req);
    assert!(e.fixed().is_file());
    assert!(e.execute(checked, || unreachable!()).is_err());
    assert!(original == e.host_image(Claude).unwrap());
    assert!(!e.fixed().exists() && !e.support.join(CONNECTIONS_FILE).exists());
    f.run(Action::Repair, Claude).unwrap();
    f.assert_enabled(&[Claude]);
}

#[test]
fn stale_uninstall_and_replaced_helper_never_begin_revocation() {
    let f = Fixture::new();
    f.run(Action::Connect, Codex).unwrap();
    let e = &f.engine;
    let req = f.request(Action::PrepareUninstall, None);
    let first = f.preview(&req).confirmation_token.unwrap();
    write(&e.journal().join("1/codex"), b"{}", 0o600);
    assert!(e.confirm(&f.gate, req.clone(), first).is_err());
    let second = f.preview(&req).confirmation_token.unwrap();
    write(&e.fixed(), b"replacement", 0o500);
    assert!(e.confirm(&f.gate, req, second).is_err());
    f.assert_enabled(&[Codex]);
    assert!(e.host_image(Codex).unwrap().managed);
    assert_eq!(fs::read_dir(e.journal()).unwrap().count(), 1);
}

#[test]
fn wrapper_using_fixed_helper_is_not_owned_and_prevents_withdrawal() {
    let f = Fixture::new();
    f.run(Action::Connect, Claude).unwrap();
    let e = &f.engine;
    let mut doc = mixed();
    doc["hooks"]["Stop"][0]["hooks"][0]["args"] = json!([e.fixed()]);
    write(&e.host_file(Claude), &encode(&doc).unwrap(), 0o600);
    let preview = f.preview(&f.request(Action::Disconnect, Some(Claude)));
    assert!(!preview.conflicts.is_empty() && preview.confirmation_token.is_none());
    let report = f.uninstall().unwrap();
    assert!(!report.safe_to_trash && e.fixed().is_file());
    assert!(f.settings(Claude) == doc);
    f.assert_enabled(&[]);
}

#[test]
fn uninstall_conflict_revokes_monitoring_but_retains_helper_and_reports_manual_review() {
    let f = Fixture::new();
    for h in CLIENTS {
        f.run(Action::Connect, h).unwrap();
    }
    let e = &f.engine;
    let mut changed = f.settings(Codex);
    changed["hooks"]["Stop"][0]["hooks"][0]["command"] =
        json!(format!("{} custom", e.fixed().display()));
    write(&e.host_file(Codex), &encode(&changed).unwrap(), 0o600);
    let report = f.uninstall().unwrap();
    assert!(!report.safe_to_trash && !report.manual_steps.is_empty());
    assert!(e.fixed().exists() && f.settings(Codex) == changed);
    assert_eq!(report.cleaned_hosts, vec![Claude, Antigravity, GrokBuild]);
    f.assert_enabled(&[]);
}

#[test]
fn antigravity_connects_preserves_other_namespaces_and_blocks_conflicts() {
    let f = Fixture::new();
    f.seed(Antigravity);
    let e = &f.engine;
    let req = f.request(Action::Connect, Some(Antigravity));
    let preview = f.preview(&req);
    assert!(preview.target_files.contains(&"~/.gemini/config/hooks.json"));
    assert!(!preview.codex_trust_required && preview.hosts[0].third_party_hooks);
    f.run(Action::Connect, Antigravity).unwrap();
    f.assert_enabled(&[Antigravity]);
    assert!(e.host_image(Antigravity).unwrap().managed);
    assert!(f.settings(Antigravity)["other-tool"]["Stop"][0]["command"] == "fixture-observer");
    assert!(f.settings(Antigravity)["coding-lights"]["PostToolUse"][0]["matcher"] == "*");

    // Tampering with the coding-lights namespace must block preview.
    let mut tampered = f.settings(Antigravity);
    tampered["coding-lights"]["Stop"][0]["command"] = json!("tampered");
    write(&e.host_file(Antigravity), &encode(&tampered).unwrap(), 0o644);
    let conflict = f.preview(&f.request(Action::Disconnect, Some(Antigravity)));
    assert!(!conflict.conflicts.is_empty() && conflict.confirmation_token.is_none());

    // Restoring valid state allows clean disconnect and helper withdrawal.
    f.seed(Antigravity);
    f.run(Action::Repair, Antigravity).unwrap();
    assert!(f.run(Action::Disconnect, Antigravity).unwrap().manual.is_empty());
    assert!(!e.host_image(Antigravity).unwrap().managed);
    assert!(f.settings(Antigravity)["other-tool"]["Stop"][0]["command"] == "fixture-observer");
    assert!(!e.fixed().exists());
    f.assert_enabled(&[]);
}

#[test]
fn grok_build_connects_preserves_foreign_hooks_and_disconnects_cleanly() {
    let f = Fixture::new();
    f.seed(GrokBuild);
    let preview = f.preview(&f.request(Action::Connect, Some(GrokBuild)));
    assert!(preview.target_files.contains(&"~/.cursor/hooks.json"));
    assert!(!preview.codex_trust_required && preview.hosts[0].third_party_hooks);
    let outcome = f.run(Action::Connect, GrokBuild).unwrap();
    assert!(outcome.manual.is_empty());
    f.assert_enabled(&[GrokBuild]);
    assert!(f.engine.host_image(GrokBuild).unwrap().managed);
    assert!(f.settings(GrokBuild)["hooks"]["stop"][0]["command"] == "fixture-observer");

    let outcome = f.run(Action::Disconnect, GrokBuild).unwrap();
    assert!(outcome.manual.is_empty());
    assert!(!f.engine.host_image(GrokBuild).unwrap().managed);
    assert!(!f.engine.fixed().exists());
    assert!(f.settings(GrokBuild)["hooks"]["stop"][0]["command"] == "fixture-observer");
    f.assert_enabled(&[]);
}

#[test]
fn connect_writes_layer_one_runtime_flags_and_disconnect_clears_only_that_host() {
    let f = Fixture::new();
    let e = &f.engine;
    f.run(Action::Connect, Claude).unwrap();
    f.run(Action::Connect, Codex).unwrap();
    f.run(Action::Connect, Antigravity).unwrap();
    f.run(Action::Connect, GrokBuild).unwrap();

    let read_runtime = || -> Value {
        let (id, bytes) =
            read(&e.support.join(config::RUNTIME_CONFIG_FILE), Kind::PrivateRw).unwrap().unwrap();
        assert_eq!(id.mode & 0o7777, 0o600);
        coding_lights_os_lite::private_files::parse_strict_json_object(&bytes).unwrap()
    };
    let rt = read_runtime();
    assert_eq!(rt["claude"]["conversationMetadataAccessEnabled"], true);
    assert_eq!(rt["claude"]["statusLineQuotaAccessEnabled"], false);
    assert_eq!(rt["codex"]["sessionAccessEnabled"], true);
    assert_eq!(rt["codex"]["conversationMetadataAccessEnabled"], true);
    assert_eq!(rt["codex"]["quotaNetworkAccessEnabled"], false);
    assert_eq!(rt["antigravity"]["hookAccessEnabled"], true);
    assert_eq!(rt["antigravity"]["conversationMetadataAccessEnabled"], true);
    assert_eq!(rt["antigravity"]["cliStatusLineQuotaAccessEnabled"], false);
    assert_eq!(rt["grokBuild"]["conversationMetadataAccessEnabled"], true);

    // Disconnect Claude: clears Claude flags while preserving Codex/Antigravity/GrokBuild.
    f.run(Action::Disconnect, Claude).unwrap();
    let rt = read_runtime();
    assert_eq!(rt["claude"]["conversationMetadataAccessEnabled"], false);
    assert_eq!(rt["codex"]["sessionAccessEnabled"], true);
    assert_eq!(rt["antigravity"]["hookAccessEnabled"], true);
    assert_eq!(rt["grokBuild"]["conversationMetadataAccessEnabled"], true);

    // PrepareUninstall clears all host flags.
    let report = f.uninstall().unwrap();
    assert!(report.safe_to_trash);
    let rt = read_runtime();
    assert_eq!(rt["codex"]["sessionAccessEnabled"], false);
    assert_eq!(rt["antigravity"]["hookAccessEnabled"], false);
    assert_eq!(rt["grokBuild"]["conversationMetadataAccessEnabled"], false);
}

#[test]
fn claude_quota_enable_repair_preservation_custom_statusline_and_disable() {
    let f = Fixture::new();
    let e = &f.engine;
    // Quota toggle requires connecting Claude first.
    assert!(e.preview(&f.gate, f.request(Action::EnableQuota, Some(Claude))).is_err());

    f.seed(Claude);
    f.run(Action::Connect, Claude).unwrap();
    assert!(f.settings(Claude).get("statusLine").is_none());

    // Enable Layer 2 quota -> writes statusLine + runtime.json flag.
    f.run(Action::EnableQuota, Claude).unwrap();
    let status_cmd = f.settings(Claude)["statusLine"]["command"].as_str().unwrap().to_owned();
    assert!(status_cmd.contains("'statusline' 'claude'"));
    let runtime_bytes = fs::read(e.support.join(config::RUNTIME_CONFIG_FILE)).unwrap();
    let runtime_json: serde_json::Value = serde_json::from_slice(&runtime_bytes).unwrap();
    assert!(runtime_json.get("break").is_none());
    let flags = config::parse_host_quota_flags(&runtime_bytes).unwrap();
    assert!(flags.claude);

    // Repairing ordinary Claude hooks MUST preserve the enabled statusLine!
    f.run(Action::Repair, Claude).unwrap();
    assert_eq!(f.settings(Claude)["statusLine"]["command"], status_cmd);
    let runtime_after_repair: serde_json::Value = serde_json::from_slice(
        &fs::read(e.support.join(config::RUNTIME_CONFIG_FILE)).unwrap(),
    ).unwrap();
    assert!(runtime_after_repair.get("break").is_none());

    // Disabling quota removes only Coding Lights statusLine while keeping hooks intact.
    f.run(Action::DisableQuota, Claude).unwrap();
    assert!(f.settings(Claude).get("statusLine").is_none());
    assert!(e.host_image(Claude).unwrap().managed);
    let runtime_after_disable = fs::read(e.support.join(config::RUNTIME_CONFIG_FILE)).unwrap();
    let runtime_after_disable_json: serde_json::Value = serde_json::from_slice(&runtime_after_disable).unwrap();
    assert!(runtime_after_disable_json.get("break").is_none());
    let flags = config::parse_host_quota_flags(&runtime_after_disable).unwrap();
    assert!(!flags.claude);

    // User custom statusLine is detected in preview and preserved untouched on EnableQuota.
    let mut with_custom = f.settings(Claude);
    with_custom["statusLine"] = json!({"type": "command", "command": "my-custom-status"});
    write(&e.host_file(Claude), &encode(&with_custom).unwrap(), 0o600);
    let preview = f.preview(&f.request(Action::EnableQuota, Some(Claude)));
    assert!(preview.plan.contains(&ConnectionNotice::for_host(
        ConnectionCode::CustomStatusLinePreserved,
        Claude,
    )));
    f.run(Action::EnableQuota, Claude).unwrap();
    assert_eq!(f.settings(Claude)["statusLine"]["command"], "my-custom-status");
}

#[test]
fn antigravity_quota_cli_statusline_lifecycle_and_cleanup_on_disconnect() {
    let f = Fixture::new();
    let e = &f.engine;
    f.seed(Antigravity);
    f.run(Action::Connect, Antigravity).unwrap();
    assert!(!e.antigravity_cli_file().exists());

    // Enable Antigravity quota -> installs ~/.gemini/antigravity-cli/settings.json + flag.
    let preview = f.preview(&f.request(Action::EnableQuota, Some(Antigravity)));
    assert!(preview.target_files.contains(&ANTIGRAVITY_CLI_DISPLAY_FILE));
    f.run(Action::EnableQuota, Antigravity).unwrap();
    let cli_doc = coding_lights_os_lite::private_files::parse_strict_json_object(
        &fs::read(e.antigravity_cli_file()).unwrap(),
    )
    .unwrap();
    assert!(cli_doc["statusLine"]["command"]
        .as_str()
        .unwrap()
        .contains("'statusline' 'antigravity'"));
    assert_eq!(cli_doc["statusLine"]["stack_with_default"], true);
    assert!(e.antigravity_cli_image().unwrap().managed);

    // If antigravity-cli statusLine is removed externally while quota flag stays enabled,
    // Repair(Antigravity) must restore it cleanly.
    write(&e.antigravity_cli_file(), b"{}", 0o600);
    assert!(!e.antigravity_cli_image().unwrap().managed);
    f.run(Action::Repair, Antigravity).unwrap();
    assert!(e.antigravity_cli_image().unwrap().managed);

    // Disconnecting Antigravity removes BOTH hooks.json AND antigravity-cli/settings.json statusLine,
    // allowing clean helper withdrawal!
    let outcome = f.run(Action::Disconnect, Antigravity).unwrap();
    assert!(outcome.manual.is_empty());
    assert!(!e.host_image(Antigravity).unwrap().managed);
    assert!(!e.antigravity_cli_image().unwrap().managed);
    assert!(!e.fixed().exists());
}

#[test]
fn codex_quota_toggles_runtime_flag_without_editing_hooks() {
    let f = Fixture::new();
    let e = &f.engine;
    f.seed(Codex);
    f.run(Action::Connect, Codex).unwrap();
    let hooks_before = e.host_image(Codex).unwrap();

    f.run(Action::EnableQuota, Codex).unwrap();
    assert!(e.host_image(Codex).unwrap() == hooks_before);
    let flags = config::parse_host_quota_flags(
        &fs::read(e.support.join(config::RUNTIME_CONFIG_FILE)).unwrap(),
    )
    .unwrap();
    assert!(flags.codex);

    f.run(Action::DisableQuota, Codex).unwrap();
    assert!(e.host_image(Codex).unwrap() == hooks_before);
    let flags = config::parse_host_quota_flags(
        &fs::read(e.support.join(config::RUNTIME_CONFIG_FILE)).unwrap(),
    )
    .unwrap();
    assert!(!flags.codex);

    // GrokBuild does not support Layer 2 quota toggle even when already connected.
    f.run(Action::Connect, GrokBuild).unwrap();
    assert_eq!(
        e.preview(&f.gate, f.request(Action::EnableQuota, Some(GrokBuild))).err(),
        Some(ConnectionCode::UnsupportedQuotaHost),
    );
    assert_eq!(
        e.preview(&f.gate, f.request(Action::DisableQuota, Some(GrokBuild))).err(),
        Some(ConnectionCode::UnsupportedQuotaHost),
    );

    // A 0400 runtime.json (rejected by normal runtime readers) must NEVER be silently
    // accepted and rewritten to 0600 by an unrelated host connection transaction.
    f.run(Action::EnableQuota, Codex).unwrap();
    let runtime_path = e.support.join(config::RUNTIME_CONFIG_FILE);
    assert!(config::read_host_quota_flags(&e.support).codex);
    fs::set_permissions(&runtime_path, fs::Permissions::from_mode(0o400)).unwrap();
    assert!(!config::read_host_quota_flags(&e.support).codex);
    assert_eq!(
        e.preview(&f.gate, f.request(Action::Connect, Some(GrokBuild))).err(),
        Some(ConnectionCode::UnsafePaths),
    );
    assert_eq!(
        fs::symlink_metadata(&runtime_path).unwrap().mode() & 0o7777,
        0o400,
        "failed transaction must leave unsafe 0400 runtime.json untouched",
    );
    assert!(!config::read_host_quota_flags(&e.support).codex);
}

#[test]
fn checkout_setup_home_isolation_blocks_default_support_dir() {
    let base = env::temp_dir().canonicalize().unwrap().join(format!("cl-iso-{}", random_id()));
    fs::DirBuilder::new().mode(0o700).create(&base).unwrap();
    let default_support = base
        .join("Library/Application Support")
        .join(config::DEFAULT_APP_SUPPORT_DIR_NAME);
    assert!(resolve_checkout_setup_home(&base, &default_support).is_err());

    let isolated_support = base.join("dev-support");
    let dev_home = resolve_checkout_setup_home(&base, &isolated_support).unwrap();
    assert_eq!(dev_home, isolated_support.join("dev-home"));
    assert!(directory(&dev_home, true).unwrap().is_some());
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn detect_installed_hosts_finds_local_markers() {
    let base = env::temp_dir().canonicalize().unwrap().join(format!("cl-detect-{}", random_id()));
    fs::DirBuilder::new().mode(0o700).create(&base).unwrap();
    fs::create_dir(base.join(".claude")).unwrap();
    fs::create_dir(base.join(".cursor")).unwrap();
    let detected = detect_installed_hosts(&base);
    assert!(detected.contains(&Claude));
    assert!(detected.contains(&GrokBuild));
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn fresh_connect_resets_stale_network_quota_while_repair_preserves_active_consent() {
    let f = Fixture::new();
    let e = &f.engine;
    f.seed(Codex);
    // Orphan runtime.json with network quota enabled while Codex is not connected.
    mkdir(&e.support).unwrap();
    write(
        &e.support.join(config::RUNTIME_CONFIG_FILE),
        br#"{"schemaVersion":1,"codex":{"quotaNetworkAccessEnabled":true}}"#,
        0o600,
    );
    f.run(Action::Connect, Codex).unwrap();
    let after_connect = config::parse_host_quota_flags(
        &fs::read(e.support.join(config::RUNTIME_CONFIG_FILE)).unwrap(),
    )
    .unwrap();
    assert!(!after_connect.codex, "fresh Connect must never silently inherit network quota");

    // Explicit EnableQuota + Repair preserves active consent.
    f.run(Action::EnableQuota, Codex).unwrap();
    f.run(Action::Repair, Codex).unwrap();
    let after_repair = config::parse_host_quota_flags(
        &fs::read(e.support.join(config::RUNTIME_CONFIG_FILE)).unwrap(),
    )
    .unwrap();
    assert!(after_repair.codex, "Repair on already-connected host must preserve quota consent");
}

#[test]
fn interrupted_single_host_disconnect_revokes_authorization_before_hook_cleanup() {
    let mut f = Fixture::new();
    f.run(Action::Connect, Claude).unwrap();
    f.run(Action::Connect, Codex).unwrap();
    f.engine.interrupt = Some(|_, phase| {
        if phase == "claude" {
            Err(ConnectionCode::OperationInterrupted)
        } else {
            Ok(())
        }
    });
    assert!(matches!(
        f.run(Action::Disconnect, Claude),
        Err(ConnectionCode::OperationInterrupted)
    ));
    // Forward-only revocation: Claude is already removed from connections.json.
    f.assert_enabled(&[Codex]);
    f.engine.interrupt = None;
    f.run(Action::Disconnect, Claude).unwrap();
    f.assert_enabled(&[Codex]);
    assert!(!f.engine.host_image(Claude).unwrap().managed);
}

#[test]
fn disable_quota_preview_lists_shared_helper_when_rewritten() {
    let f = Fixture::new();
    f.seed(Claude);
    f.run(Action::Connect, Claude).unwrap();
    f.run(Action::EnableQuota, Claude).unwrap();
    let claude_disable = f.preview(&f.request(Action::DisableQuota, Some(Claude)));
    assert!(claude_disable
        .target_files
        .contains(&"<support>/native-hook-bin/coding-lights-native-helper"));

    f.seed(Antigravity);
    f.run(Action::Connect, Antigravity).unwrap();
    f.run(Action::EnableQuota, Antigravity).unwrap();
    let ag_disable = f.preview(&f.request(Action::DisableQuota, Some(Antigravity)));
    assert!(ag_disable
        .target_files
        .contains(&"<support>/native-hook-bin/coding-lights-native-helper"));
}

#[test]
fn pending_antigravity_cli_receipt_change_invalidates_recovery_confirmation() {
    let f = Fixture::new();
    let e = &f.engine;
    f.run(Action::Connect, Antigravity).unwrap();
    f.run(Action::EnableQuota, Antigravity).unwrap();
    let active = e.journal().join("active");
    rename(&e.journal().join("2"), &active, libc::RENAME_EXCL).unwrap();
    let req = f.request(Action::Repair, Some(Antigravity));
    let token = f.preview(&req).confirmation_token.unwrap();
    // Tampering with active/antigravity-cli after preview must invalidate confirmation.
    write(&active.join("antigravity-cli"), b"{}", 0o600);
    assert!(e.confirm(&f.gate, req, token).is_err());
}

#[test]
fn repeated_connect_on_already_connected_antigravity_preserves_quota_and_cli_statusline() {
    let f = Fixture::new();
    let e = &f.engine;
    f.seed(Antigravity);
    f.run(Action::Connect, Antigravity).unwrap();
    f.run(Action::EnableQuota, Antigravity).unwrap();
    assert!(e.antigravity_cli_image().unwrap().managed);

    // Idempotent Connect on an already-connected host keeps quota flag and CLI statusLine in sync.
    f.run(Action::Connect, Antigravity).unwrap();
    let flags = config::parse_host_quota_flags(
        &fs::read(e.support.join(config::RUNTIME_CONFIG_FILE)).unwrap(),
    )
    .unwrap();
    assert!(flags.antigravity);
    assert!(e.antigravity_cli_image().unwrap().managed);
}

#[test]
fn repair_preserves_user_disabled_local_read_flags() {
    let f = Fixture::new();
    let e = &f.engine;
    for host in [Claude, Codex, GrokBuild, Antigravity] {
        f.seed(host);
        f.run(Action::Connect, host).unwrap();
    }
    // User explicitly disables local read/metadata enhancers in runtime.json.
    write(
        &e.support.join(config::RUNTIME_CONFIG_FILE),
        br#"{
          "schemaVersion": 1,
          "claude": { "conversationMetadataAccessEnabled": false, "statusLineQuotaAccessEnabled": false },
          "codex": { "sessionAccessEnabled": false, "conversationMetadataAccessEnabled": false, "quotaNetworkAccessEnabled": false },
          "grokBuild": { "conversationMetadataAccessEnabled": false },
          "antigravity": { "hookAccessEnabled": false, "conversationMetadataAccessEnabled": false, "cliStatusLineQuotaAccessEnabled": false }
        }"#,
        0o600,
    );

    for host in [Claude, Codex, GrokBuild, Antigravity] {
        let preview = f.preview(&f.request(Action::Repair, Some(host)));
        assert!(
            !preview
                .plan
                .contains(&ConnectionNotice::of(ConnectionCode::EnableLocalMetadata)),
            "Repair on already-connected {host:?} must not claim to re-enable local metadata"
        );
        f.run(Action::Repair, host).unwrap();
    }

    let rt: Value = coding_lights_os_lite::private_files::parse_strict_json_object(
        &fs::read(e.support.join(config::RUNTIME_CONFIG_FILE)).unwrap(),
    )
    .unwrap();
    assert_eq!(rt["claude"]["conversationMetadataAccessEnabled"], false);
    assert_eq!(rt["codex"]["sessionAccessEnabled"], false);
    assert_eq!(rt["codex"]["conversationMetadataAccessEnabled"], false);
    assert_eq!(rt["grokBuild"]["conversationMetadataAccessEnabled"], false);
    assert_eq!(rt["antigravity"]["hookAccessEnabled"], false);
    assert_eq!(rt["antigravity"]["conversationMetadataAccessEnabled"], false);
}

#[test]
fn recovery_preview_from_quota_action_lists_interrupted_install_files() {
    let f = Fixture::new();
    let e = &f.engine;
    f.seed(Codex);
    f.run(Action::Connect, Codex).unwrap();
    f.seed(Claude);
    f.run(Action::Connect, Claude).unwrap();
    // Turn Claude's committed tx (#2) back into an active interrupted transaction.
    rename(&e.journal().join("2"), &e.journal().join("active"), libc::RENAME_EXCL).unwrap();
    let preview = f.preview(&f.request(Action::EnableQuota, Some(Codex)));
    assert!(preview.recovery_required);
    assert!(preview.plan.contains(&ConnectionNotice::of(ConnectionCode::RecoverInterrupted)));
    assert!(preview.target_files.contains(&"~/.claude/settings.json"));
    assert!(preview.target_files.contains(&"<support>/connections.json"));
    assert!(preview.target_files.contains(&"<support>/native-hook-bin/coding-lights-native-helper"));
}

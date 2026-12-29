use crate::runtime_config::{ui_preference, LanguagePreference};
use std::sync::Mutex;
use tauri::{menu::{CheckMenuItem, MenuItem}, AppHandle, Emitter, Manager, Runtime, WebviewWindow};

#[cfg(target_os = "macos")]
fn system_is_chinese() -> bool {
    objc2_foundation::NSLocale::preferredLanguages()
        .firstObject()
        .is_some_and(|tag| is_chinese(&tag.to_string()))
}

#[cfg(windows)]
fn system_is_chinese() -> bool {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetUserDefaultUILanguage() -> u16;
    }
    // PRIMARYLANGID is the low 10 bits of LANGID. LANG_CHINESE is 0x04.
    unsafe { GetUserDefaultUILanguage() & 0x03ff == 0x04 }
}

#[cfg(not(any(target_os = "macos", windows)))]
fn system_is_chinese() -> bool {
    ["LC_ALL", "LC_MESSAGES", "LANG"].iter()
        .filter_map(|key| std::env::var(key).ok())
        .find(|value| !value.is_empty())
        .is_some_and(|tag| is_chinese(&tag))
}

#[cfg(any(not(windows), test))]
fn is_chinese(tag: &str) -> bool {
    tag.split(['-', '_', '.']).next().is_some_and(|lang| lang.eq_ignore_ascii_case("zh"))
}

// One source for the tray, file chooser and all three private webviews.
#[derive(Clone, Copy, PartialEq, serde::Serialize)]
pub(crate) struct UiLanguage {
    preference: LanguagePreference,
    pub(crate) chinese: bool,
}

impl UiLanguage {
    pub(crate) fn resolve(preference: LanguagePreference) -> Self {
        let chinese = match preference {
            LanguagePreference::System => system_is_chinese(),
            LanguagePreference::Zh => true,
            LanguagePreference::En => false,
        };
        Self { preference, chinese }
    }

    pub(crate) fn load() -> Self {
        Self::resolve(ui_preference(None).unwrap_or_default())
    }
}

pub(crate) struct TrayLabels<R: Runtime> {
    pub(crate) items: [MenuItem<R>; 5],
    pub(crate) setup: Option<MenuItem<R>>,
    pub(crate) dance: CheckMenuItem<R>,
}

pub(crate) fn tray_labels(chinese: bool) -> [&'static str; 7] {
    if chinese {
        ["显示", "连接与设置", "现在放松眼睛", "现在运动一分钟", "隐藏", "退出", "运动提醒"]
    } else {
        ["Show", "Connections & Setup", "Rest your eyes", "Move for a minute", "Hide", "Quit", "Movement reminders"]
    }
}

fn persist_language_preference(
    preference: LanguagePreference,
    running_from_dmg: bool,
    save: impl FnOnce(LanguagePreference) -> Result<LanguagePreference, String>,
) -> Result<(), String> {
    if running_from_dmg {
        return Ok(());
    }
    save(preference).map(|_| ())
}

#[tauri::command]
pub(crate) fn ui_language<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    preference: Option<LanguagePreference>,
) -> Result<UiLanguage, String> {
    let state = app.state::<Mutex<UiLanguage>>();
    let mut current = state.lock().unwrap_or_else(|p| p.into_inner());
    let value = preference.unwrap_or(current.preference);
    if value != current.preference {
        if window.label() != "panel" && window.label() != "setup" {
            return Err("Language change requires the panel or setup window".into());
        }
        persist_language_preference(value, crate::setup_is_running_from_dmg(&app), |pref| {
            ui_preference(Some(pref))
        })?;
    }
    let next = UiLanguage::resolve(value);
    if *current == next {
        return Ok(next);
    }
    let refresh = current.chinese != next.chinese;
    *current = next;
    drop(current);
    if refresh {
        let labels = tray_labels(next.chinese);
        let menu = app.state::<TrayLabels<R>>();
        for (item, idx) in menu.items.iter().zip([0usize, 2, 3, 4, 5]) {
            let _ = item.set_text(labels[idx]);
        }
        if let Some(setup_item) = &menu.setup {
            let _ = setup_item.set_text(labels[1]);
        }
        let _ = menu.dance.set_text(labels[6]);
    }
    let _ = app.emit("ui-language-changed", next);
    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn language_and_tray_respect_the_selected_mode() {
        for tag in ["zh-CN", "zh_hk", "zh-Hant-TW", "ZH"] {
            assert!(is_chinese(tag));
        }
        for tag in ["fr", "en-US", "", "zhx"] {
            assert!(!is_chinese(tag));
        }
        assert_eq!(UiLanguage::resolve(LanguagePreference::System).chinese, system_is_chinese());
        assert_eq!(tray_labels(UiLanguage::resolve(LanguagePreference::En).chinese)[5], "Quit");
        assert_eq!(tray_labels(UiLanguage::resolve(LanguagePreference::Zh).chinese)[5], "退出");
    }

    #[test]
    fn running_from_dmg_keeps_language_changes_in_memory_without_disk_writes() {
        let mut writes = 0usize;
        persist_language_preference(LanguagePreference::En, true, |_| {
            writes += 1;
            Ok(LanguagePreference::En)
        })
        .unwrap();
        assert_eq!(writes, 0, "DMG mode must never persist language changes to disk");

        persist_language_preference(LanguagePreference::Zh, false, |pref| {
            writes += 1;
            Ok(pref)
        })
        .unwrap();
        assert_eq!(writes, 1);
    }
}

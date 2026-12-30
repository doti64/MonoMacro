use monomacro_core::io;
use monomacro_core::model::{Macro, RunStatus};
use monomacro_core::store::{atomic_write, Store};
use monomacro_core::templates::NewMacro;
use serde_json::{json, Map, Value as Json};
use std::fs;
use std::path::PathBuf;

struct Temp(PathBuf);

impl Temp {
    fn new() -> Temp {
        let dir = std::env::temp_dir().join(monomacro_core::util::new_id("monomacro-test"));
        fs::create_dir_all(&dir).unwrap();
        Temp(dir)
    }
    fn empty_store(&self) -> Store {
        fs::write(self.0.join(".seeded"), "").unwrap();
        Store::open(&self.0, None).unwrap()
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn named(name: &str) -> NewMacro {
    NewMacro { name: Some(name.into()), template: Some("afk".into()), ..Default::default() }
}

#[test]
fn first_start_adds_examples_once() {
    let t = Temp::new();
    let store = Store::open(&t.0, None).unwrap();
    let mut names: Vec<_> = store.list().iter().map(|m| m.name.clone()).collect();
    names.sort();
    assert_eq!(names, ["AFK Tapper", "Auto Clicker", "Loot & Branch Demo"]);
    let ids: Vec<String> = store.list().iter().map(|m| m.id.clone()).collect();
    let mut store = Store::open(&t.0, None).unwrap();
    for id in ids {
        store.delete(&id).unwrap();
    }
    assert!(Store::open(&t.0, None).unwrap().list().is_empty());
}

#[test]
fn first_start_copies_the_old_library() {
    let (old, new) = (Temp::new(), Temp::new());
    let mut source = old.empty_store();
    let folder = source.add_folder("Mine").unwrap()[0].id.clone();
    let mac = source.create(NewMacro { folder_id: Some(folder), ..named("Old one") }).unwrap();
    source.update_settings(json!({ "accent": "#22b8cf" }).as_object().unwrap().clone()).unwrap();

    let store = Store::open(&new.0, Some(&old.0)).unwrap();
    assert_eq!(store.get(&mac.id), Some(&mac));
    assert_eq!((store.folders().len(), store.settings().accent.as_str()), (1, "#22b8cf"));
    // Independent of the original from now on.
    drop(old);
    assert_eq!(Store::open(&new.0, None).unwrap().get(&mac.id), Some(&mac));
}

#[test]
fn saving_and_statistics() {
    let t = Temp::new();
    let mut store = t.empty_store();
    let mac = store.create(named("One")).unwrap();
    store.record_run(&mac.id, RunStatus::Error).unwrap();
    // An editor that has not heard of the run yet must not undo its statistics.
    store.save(Macro { name: "Renamed".into(), ..mac.clone() }).unwrap();
    let store = Store::open(&t.0, None).unwrap();
    let stored = store.get(&mac.id).unwrap();
    assert_eq!((stored.name.as_str(), stored.stats.runs, stored.stats.last_run_status), ("Renamed", 1, Some(RunStatus::Error)));
}

#[test]
fn broken_files_do_not_hide_the_others() {
    let t = Temp::new();
    let mut store = t.empty_store();
    let mac = store.create(named("Good")).unwrap();
    fs::write(t.0.join("macros/bad.json"), "{ not json").unwrap();
    fs::write(t.0.join("macros/cut.json.123.tmp"), "partial").unwrap();
    fs::write(t.0.join("settings.json"), "").unwrap();
    let store = Store::open(&t.0, None).unwrap();
    assert_eq!(store.list(), [&mac]);
    assert_eq!(store.warnings.len(), 2);
    assert!(t.0.join("macros/bad.json").exists() && !t.0.join("macros/cut.json.123.tmp").exists());
}

#[test]
fn a_failed_write_keeps_the_old_version() {
    let t = Temp::new();
    let file = t.0.join("doc.json");
    atomic_write(&file, b"old").unwrap();
    let mut read_only = fs::metadata(&file).unwrap().permissions();
    read_only.set_readonly(true);
    fs::set_permissions(&file, read_only.clone()).unwrap();
    // Whether a read-only file can be replaced depends on the system; losing it is never fine.
    let result = atomic_write(&file, b"new");
    let expected: &[u8] = if result.is_ok() { b"new" } else { b"old" };
    assert_eq!(fs::read(&file).unwrap(), expected);
    #[allow(clippy::permissions_set_readonly_false)]
    read_only.set_readonly(false);
    fs::set_permissions(&file, read_only).unwrap();
    assert_eq!(fs::read_dir(&t.0).unwrap().count(), 1);
}

#[test]
fn folders() {
    let t = Temp::new();
    let mut store = t.empty_store();
    let id = store.add_folder(" Games ").unwrap()[0].id.clone();
    assert!(store.add_folder("games").unwrap_err().contains("already exists"));
    assert!(store.add_folder("  ").unwrap_err().contains("cannot be empty"));
    assert_eq!(store.rename_folder(&id, "Work").unwrap()[0].name, "Work");
    let mac = store.create(NewMacro { folder_id: Some(id.clone()), ..named("x") }).unwrap();
    store.remove_folder(&id).unwrap();
    assert_eq!(store.get(&mac.id).unwrap().folder_id, None);
}

#[test]
fn settings_are_checked() {
    let t = Temp::new();
    let mut store = t.empty_store();
    let patch = json!({ "gridSize": 5000, "accent": "red", "theme": "light", "recentIds": ["gone"], "showGrid": false });
    let s = store.update_settings(patch.as_object().unwrap().clone()).unwrap();
    assert_eq!((s.grid_size, s.accent.as_str(), s.theme.as_str(), s.show_grid), (100, "#2ee6a6", "light", false));
    assert!(s.recent_ids.is_empty());
    assert_eq!(store.update_settings(Map::new()).unwrap(), s);
}

#[test]
fn recovery_draft() {
    let t = Temp::new();
    let mut store = t.empty_store();
    let mac = store.create(named("Draft")).unwrap();
    store.write_recovery(&json!(mac)).unwrap();
    store.record_run(&mac.id, RunStatus::Success).unwrap();
    assert!(store.recovery().is_none(), "statistics are not an unsaved change");
    store.write_recovery(&json!(Macro { name: "Edited".into(), ..mac.clone() })).unwrap();
    assert_eq!(json!(store.recovery().unwrap())["draft"]["name"], "Edited");
    store.delete(&mac.id).unwrap();
    assert!(store.recovery().is_none());
}

#[test]
fn export_and_import() {
    let t = Temp::new();
    let mut store = t.empty_store();
    let mac = store.create(named("Shared")).unwrap();
    let text = io::serialize_file(&mac).unwrap();
    let file: Json = serde_json::from_str(&text).unwrap();
    assert_eq!((file["version"].as_u64(), file["macro"].get("entry")), (Some(1), None));

    let files = vec![
        ("a.mmacro".into(), Ok(text)),
        ("b.mmacro".into(), Ok("{}".into())),
        ("c.mmacro".into(), Err("The file is locked.".into())),
    ];
    let result = store.import(files);
    assert_eq!(result.macros[0].name, "Shared (imported)");
    assert_eq!(result.macros[0].body, mac.body);
    assert_eq!(result.errors.len(), 2);
    assert_eq!(store.list().len(), 2);
}

#[test]
fn unusable_files_are_explained() {
    let error = |v: Json| io::parse_file(&v.to_string()).err().unwrap();
    assert!(error(json!([])).contains("does not contain"));
    assert!(error(json!({ "format": "x" })).contains("Unsupported file format \"x\""));
    assert!(error(json!({ "format": "monomacro" })).contains("invalid format version"));
    assert!(error(json!({ "format": "monomacro", "version": 9 })).contains("created with format version 9"));
    assert!(error(json!({ "format": "monomacro", "version": 2, "macro": {} })).contains("no \"actions\" list"));
    assert!(io::parse_file("{").err().unwrap().contains("not valid JSON"));
    assert_eq!(io::safe_file_name("a<b>: c / d. .", "macro"), "ab c d");
    assert_eq!(io::safe_file_name("???", "macro"), "macro");
}

#[test]
fn example_files_are_complete() {
    let folder = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples");
    let mut count = 0;
    for file in std::fs::read_dir(folder).unwrap() {
        let path = file.unwrap().path();
        if path.extension().is_none_or(|e| e != "mmacro") {
            continue;
        }
        let parsed = monomacro_core::io::parse_file(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(parsed.warnings, [""; 0], "{}", path.display());
        // Webhooks belong to a computer, so everyone has to choose their own.
        let problems: Vec<String> = monomacro_core::validate::errors(&parsed.mac).into_iter().map(|i| i.message).filter(|m| !m.contains("Choose a webhook.")).collect();
        assert_eq!(problems, [""; 0], "{}", path.display());
        count += 1;
    }
    assert!(count >= 7);
}

#[test]
fn custom_operations_belong_to_a_script() {
    let file = json!({ "format": "monomacro", "version": 2, "macro": {
        "name": "Farm", "actions": [], "entry": { "id": "main", "name": "Main" },
        "scripts": [{ "id": "s1", "name": "Farm", "owner": "main", "actions": [] }],
        "operations": [
            { "id": "o1", "name": "Dig", "owner": "s1", "actions": [] },
            { "id": "o2", "name": "From an older version", "actions": [] },
            { "id": "o3", "name": "Of a missing script", "owner": "gone", "actions": [] },
            { "id": "o4", "name": "Of an operation", "owner": "o1", "actions": [] }
        ]
    } });
    let mac = io::parse_file(&file.to_string()).unwrap().mac;
    let owners = |m: &Macro| m.operations.iter().map(|o| o.owner.clone().unwrap()).collect::<Vec<_>>();
    assert_eq!(owners(&mac), ["s1", "main", "main", "main"]);
    assert_eq!(mac.scripts[0].owner, None);

    let written = io::serialize_file(&mac).unwrap();
    let again = io::parse_file(&written).unwrap();
    assert_eq!((owners(&again.mac), again.warnings), (owners(&mac), vec![]));
}

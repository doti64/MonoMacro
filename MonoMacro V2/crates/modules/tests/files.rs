mod common;
use common::{result, value, Bench};
use monomacro_core::engine::Fault;
use monomacro_core::expr::Value;
use serde_json::{json, Value as Json};
use std::process::Command;
use std::time::{Duration, Instant};

fn junction(link: &std::path::Path, target: &std::path::Path) {
    let ok = Command::new("cmd").args(["/c", "mklink", "/J"]).args([link, target].map(|p| p.to_string_lossy().replace('/', "\\"))).output().unwrap().status.success();
    assert!(ok, "mklink");
}

#[test]
fn write_read_append_overwrite() {
    let mut b = Bench::new();
    b.ok("file.write", json!({ "path": "@write/a.txt", "text": "one\n", "mode": "create" }));
    b.fail("file.write", json!({ "path": "@write/a.txt", "text": "x", "mode": "create" }), "already exists");
    b.ok("file.write", json!({ "path": "@write/a.txt", "text": "två", "mode": "append" }));
    assert_eq!(result(&b.ok("file.read", json!({ "path": "@write/a.txt" }))), "one\ntvå");
    b.fail("file.write", json!({ "path": "@write/a.txt", "text": "x", "mode": "overwrite" }), "may not replace, move or delete");
    b.put("full/a.txt", "old");
    b.ok("file.write", json!({ "path": "@full/a.txt", "text": "new", "mode": "overwrite" }));
    assert_eq!(b.text("full/a.txt"), "new");
    b.fail("file.write", json!({ "path": "@full/no/a.txt", "text": "x" }), "does not exist");
    b.fail("file.read", json!({ "path": "@full/none.txt" }), "does not exist");
    b.put("read/big", vec![b'a'; 4 * 1024 * 1024 + 1]);
    b.fail("file.read", json!({ "path": "@read/big" }), "too large");
    b.fail("file.read", json!({ "path": "@read" }), "Could not read");
    assert_eq!(b.leftovers(), 0);
}

#[test]
fn all_files_can_be_allowed() {
    let mut b = Bench::all_files();
    b.put("outside/a.txt", "a");
    b.put("read/r.txt", "r");
    b.put("full/app/settings.json", "{}");
    assert_eq!(result(&b.ok("file.read", json!({ "path": "@outside/a.txt" }))), "a");
    b.ok("file.write", json!({ "path": "@outside/a.txt", "text": "b", "mode": "overwrite" }));
    // Also where the list of folders allows less
    b.ok("file.move", json!({ "path": "@read/r.txt", "to": "@outside/r.txt" }));
    b.ok("file.delete", json!({ "path": "@outside/a.txt", "permanent": true }));
    assert!(b.path("outside/r.txt").exists() && !b.path("outside/a.txt").exists());
    // A macro must not be able to change its own permissions.
    b.fail("file.read", json!({ "path": "@full/app/settings.json" }), "belongs to MonoMacro");
    b.fail("file.write", json!({ "path": "@full/app/settings.json", "text": "", "mode": "overwrite" }), "belongs to MonoMacro");
    b.fail("file.delete", json!({ "path": "@full", "contents": true, "permanent": true }), "is or contains");
    b.fail("file.read", json!({ "path": "\\\\.\\PhysicalDrive0" }), "not a usable path");
}

#[test]
fn stays_in_allowed_folders() {
    let mut b = Bench::new();
    b.put("outside/secret.txt", "secret");
    b.put("full/app/settings.json", "{}");
    b.put("full/private/p.txt", "p");
    b.put("read/r.txt", "r");
    b.fail("file.read", json!({ "path": "@outside/secret.txt" }), "may not use");
    b.fail("file.exists", json!({ "path": "@outside/secret.txt" }), "may not use");
    b.fail("file.read", json!({ "path": "@full/../outside/secret.txt" }), "\"..\" is not allowed");
    b.fail("file.read", json!({ "path": "@full/app/settings.json" }), "belongs to MonoMacro");
    b.fail("file.read", json!({ "path": "@full/APP/SETTINGS.JSON" }), "belongs to MonoMacro");
    b.fail("file.read", json!({ "path": "@fullish/x" }), "may not use");
    b.fail("file.write", json!({ "path": "@read/x.txt", "text": "" }), "may not write");
    b.fail("file.mkdir", json!({ "path": "@read/x" }), "may not write");
    b.fail("file.copy", json!({ "path": "@read/r.txt", "to": "@outside/x" }), "may not use");
    // The innermost folder decides.
    b.ok("file.read", json!({ "path": "@full/private/p.txt" }));
    b.fail("file.delete", json!({ "path": "@full/private/p.txt", "permanent": true }), "may not replace, move or delete");
    b.fail("file.move", json!({ "path": "@write", "to": "@full/x" }), "may not replace, move or delete");
    // Neither allowed folders nor the folders around them can go.
    b.fail("file.delete", json!({ "path": "@full", "contents": true, "permanent": true }), "is or contains");
    b.fail("file.delete", json!({ "path": "@full/app", "contents": true, "permanent": true }), "belongs to");
    // Links count as the place they lead to.
    junction(&b.path("full/link"), &b.path("outside"));
    b.fail("file.read", json!({ "path": "@full/link/secret.txt" }), "may not use");
    b.fail("file.write", json!({ "path": "@full/link/new.txt", "text": "" }), "may not use");
    b.fail("file.list", json!({ "path": "@full/link" }), "may not use");
    b.fail("file.delete", json!({ "path": "@full/link/secret.txt", "permanent": true }), "may not use");
    let listed = result(&b.ok("file.list", json!({ "path": "@full", "recursive": true })));
    assert!(!listed.contains("secret.txt") && !listed.contains("settings.json") && listed.contains("p.txt"), "{listed}");
    // Deleting a link leaves its target alone, also inside of a folder.
    b.ok("file.delete", json!({ "path": "@full/link" }));
    std::fs::create_dir(b.path("full/sub")).unwrap();
    junction(&b.path("full/sub/link"), &b.path("outside"));
    b.ok("file.copy", json!({ "path": "@full/sub", "to": "@full/sub2" }));
    assert!(!b.path("full/sub2/link").exists());
    b.ok("file.delete", json!({ "path": "@full/sub", "contents": true, "permanent": true }));
    assert_eq!(b.text("outside/secret.txt"), "secret");
    assert!(!b.path("full/sub").exists());
    // A link that leads to an allowed folder works.
    junction(&b.path("outside/in"), &b.path("read"));
    b.ok("file.read", json!({ "path": "@outside/in/r.txt" }));
}

#[test]
fn copy_move_delete() {
    let mut b = Bench::new();
    b.put("full/a.txt", "a");
    b.put("full/b.txt", "b");
    b.fail("file.copy", json!({ "path": "@full/a.txt", "to": "@full/b.txt" }), "already exists");
    b.ok("file.copy", json!({ "path": "@full/a.txt", "to": "@full/b.txt", "overwrite": true }));
    assert_eq!(b.text("full/b.txt"), "a");
    b.put("full/c.txt", "c");
    b.fail("file.move", json!({ "path": "@full/a.txt", "to": "@full/c.txt" }), "already exists");
    b.fail("file.move", json!({ "path": "@full/a.txt", "to": "@full/private", "overwrite": true }), "may not");
    b.ok("file.move", json!({ "path": "@full/a.txt", "to": "@full/c.txt", "overwrite": true }));
    assert_eq!(b.text("full/c.txt"), "a");
    // Only the case changes.
    b.ok("file.move", json!({ "path": "@full/c.txt", "to": "@full/C.TXT" }));
    assert!(result(&b.ok("file.list", json!({ "path": "@full", "pattern": "c*" }))).contains("C.TXT"));
    b.ok("file.mkdir", json!({ "path": "@full/d/e/f" }));
    b.ok("file.mkdir", json!({ "path": "@full/d/e/f" }));
    b.put("full/d/e/x.txt", "x");
    b.fail("file.copy", json!({ "path": "@full/d", "to": "@full/d/e/g" }), "into itself");
    b.ok("file.copy", json!({ "path": "@full/d", "to": "@full/d2" }));
    b.fail("file.copy", json!({ "path": "@full/d", "to": "@full/d2", "overwrite": true }), "already exists");
    assert_eq!(b.text("full/d2/e/x.txt"), "x");
    b.fail("file.delete", json!({ "path": "@full/d2", "permanent": true }), "not empty");
    b.ok("file.delete", json!({ "path": "@full/d2", "permanent": true, "contents": true }));
    b.ok("file.move", json!({ "path": "@full/d", "to": "@full/d3" }));
    assert_eq!(b.text("full/d3/e/x.txt"), "x");
    b.fail("file.delete", json!({ "path": "@full/none", "permanent": true }), "does not exist");
    assert_eq!(b.leftovers(), 0);
}

#[test]
fn locked_files_are_reported() {
    use std::os::windows::fs::OpenOptionsExt;
    let mut b = Bench::new();
    b.put("full/a.txt", "a");
    let lock = std::fs::OpenOptions::new().read(true).share_mode(1).open(b.path("full/a.txt")).unwrap();
    b.fail("file.write", json!({ "path": "@full/a.txt", "text": "b", "mode": "overwrite" }), "Could not write");
    b.fail("file.delete", json!({ "path": "@full/a.txt", "permanent": true }), "using it");
    // Short locks do not matter.
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(300));
        drop(lock);
    });
    b.ok("file.write", json!({ "path": "@full/a.txt", "text": "b", "mode": "overwrite" }));
    assert_eq!((b.text("full/a.txt"), b.leftovers()), ("b".into(), 0));
}

#[test]
fn list_exists_info() {
    let mut b = Bench::new();
    for name in ["b.txt", "a.TXT", "c.log"] {
        b.put(&format!("read/{name}"), "123");
    }
    std::fs::create_dir(b.path("read/sub")).unwrap();
    b.put("read/sub/d.txt", "");
    let list = b.ok("file.list", json!({ "path": "@read", "pattern": "*.txt", "what": "file", "recursive": true }));
    assert_eq!(value(&list, "count"), Value::Num(3.0));
    let paths: Vec<String> = serde_json::from_str(&result(&list)).unwrap();
    assert_eq!(paths[0], b.path("read/a.TXT").to_string_lossy().replace('/', "\\"));
    for (name, what, found) in [("a.txt", "any", true), ("a.txt", "folder", false), ("sub", "folder", true), ("no/x", "any", false), ("a.txt/x", "any", false)] {
        let reply = b.ok("file.exists", json!({ "path": format!("@read/{name}"), "what": what }));
        assert_eq!(value(&reply, "result"), Value::Bool(found), "{name}");
    }
    let info: Json = serde_json::from_str(&result(&b.ok("file.info", json!({ "path": "@read/c.log" })))).unwrap();
    assert_eq!((&info["size"], &info["type"], &info["name"]), (&json!(3), &json!("file"), &json!("c.log")));
}

#[test]
fn dry_runs_change_nothing() {
    let mut b = Bench::with(&[], true);
    b.put("full/a.txt", "a");
    for (kind, params) in [
        ("file.write", json!({ "path": "@full/a.txt", "text": "b", "mode": "overwrite" })),
        ("file.write", json!({ "path": "@full/n.txt", "text": "b" })),
        ("file.copy", json!({ "path": "@full/a.txt", "to": "@full/n.txt" })),
        ("file.move", json!({ "path": "@full/a.txt", "to": "@full/n.txt" })),
        ("file.delete", json!({ "path": "@full/a.txt" })),
        ("file.mkdir", json!({ "path": "@full/n.txt" })),
        ("file.watch", json!({ "path": "@full" })),
    ] {
        assert!(b.ok(kind, params).message.starts_with("Dry run"), "{kind}");
    }
    b.fail("file.delete", json!({ "path": "@read/a.txt" }), "may not");
    assert_eq!(b.text("full/a.txt"), "a");
    assert!(!b.path("full/n.txt").exists());
}

#[test]
fn watch() {
    let mut b = Bench::new();
    let any = json!({ "path": "@read", "pattern": "*.txt", "timeoutMs": 200 });
    let created = json!({ "path": "@read", "pattern": "*.txt", "change": "created", "timeoutMs": 5000 });
    b.fail("file.watch", any.clone(), "Nothing changed");
    b.put("read/x.log", "");
    b.put("read/a.txt", "1");
    // The watcher has been active since the first step.
    assert!(result(&b.ok("file.watch", any.clone())).ends_with("a.txt"));
    b.fail("file.watch", any.clone(), "Nothing changed");
    let path = b.path("read/b.txt");
    let writer = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(300));
        std::fs::write(path, "x").unwrap();
    });
    assert!(result(&b.ok("file.watch", created)).ends_with("b.txt"));
    writer.join().unwrap();
    assert!(b.ok("file.watch", any.clone()).message.contains("b.txt"));
    std::fs::rename(b.path("read/b.txt"), b.path("read/c.txt")).unwrap();
    let reply = b.ok("file.watch", json!({ "path": "@read", "pattern": "*.txt", "timeoutMs": 200 }));
    assert!(reply.message.ends_with("c.txt was renamed"), "{}", reply.message);
    std::fs::remove_dir_all(b.path("read")).unwrap();
    // First the changes that are still waiting, then the missing folder.
    let gone = (0..9).any(|_| matches!(b.run("file.watch", json!({ "path": "@read", "pattern": "*.none", "timeoutMs": 6000 })), Err(Fault::Failed(e)) if e.contains("not")));
    assert!(gone);
}

#[test]
fn stopping_ends_waiting_and_copying() {
    for (kind, params) in [("file.watch", json!({ "path": "@full" })), ("file.copy", json!({ "path": "@full/large", "to": "@full/copy" }))] {
        let mut b = Bench::new();
        // Zeros take no time to create, but to copy.
        std::fs::File::create(b.path("full/large")).unwrap().set_len(4 << 30).unwrap();
        let stopper = b.control.clone();
        let stop = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(250));
            stopper.stop();
            Instant::now()
        });
        assert!(matches!(b.run(kind, params), Err(Fault::Stopped)), "{kind}");
        let took = stop.join().unwrap().elapsed();
        assert!(took < Duration::from_millis(1500), "{kind}: {took:?}");
        assert_eq!(b.leftovers(), 0);
        assert!(!b.path("full/copy").exists());
    }
}

/// Leaves a small file in the recycle bin: `cargo test -- --ignored recycle`
#[test]
#[ignore]
fn recycle_bin() {
    let mut b = Bench::new();
    b.put("full/monomacro-test.txt", "a");
    let reply = b.ok("file.delete", json!({ "path": "@full/monomacro-test.txt" }));
    assert!(reply.message.contains("recycle bin"));
    assert!(!b.path("full/monomacro-test.txt").exists());
}

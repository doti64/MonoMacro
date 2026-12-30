#![allow(dead_code)]
use monomacro_core::access::{Access, FolderGrant, Level};
use monomacro_core::control::Control;
use monomacro_core::engine::Fault;
use monomacro_core::expr::Value;
use monomacro_core::modules::{self, Reply};
use monomacro_core::picture::Picture;
use monomacro_modules::Modules;
use serde_json::{json, Value as Json};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use url::Url;

/// A folder that is removed after the test, with access to `full`, `write` and `read` in it.
pub struct Bench {
    pub dir: PathBuf,
    pub control: Arc<Control>,
    pub modules: Modules,
    pub log: Vec<String>,
    /// Webhooks by id. Unlike the real ones they may be on this computer.
    pub hooks: Arc<Mutex<HashMap<String, Url>>>,
    /// For the next steps.
    pub images: Vec<Arc<Picture>>,
}

impl Bench {
    pub fn new() -> Bench {
        Bench::with(&[], false)
    }

    pub fn with(sites: &[&str], dry: bool) -> Bench {
        Bench::build(sites, dry, false)
    }

    /// With "Allow all files" in the settings.
    pub fn all_files() -> Bench {
        Bench::build(&[], false, true)
    }

    fn build(sites: &[&str], dry: bool, all_files: bool) -> Bench {
        static COUNTER: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!("monomacro-test-{}-{}", std::process::id(), COUNTER.fetch_add(1, Ordering::Relaxed)));
        let mut folders = Vec::new();
        for (name, access) in [("full", Level::Full), ("write", Level::Write), ("read", Level::Read), ("full/private", Level::Read)] {
            std::fs::create_dir_all(dir.join(name)).unwrap();
            folders.push(FolderGrant { path: dir.join(name).to_string_lossy().into_owned(), access });
        }
        std::fs::create_dir_all(dir.join("full/app")).unwrap();
        std::fs::create_dir_all(dir.join("outside")).unwrap();
        let access = Access { all_files, folders, sites: sites.iter().map(|s| s.to_string()).collect(), ..Default::default() };
        let control = Arc::new(Control::default());
        let hooks: Arc<Mutex<HashMap<String, Url>>> = Arc::default();
        let find = hooks.clone();
        let modules = Modules::new(&control, access, &dir.join("full/app"), Box::new(move |id| find.lock().unwrap().get(id).cloned().ok_or("not set up".into())), dry);
        Bench { dir, control, modules, log: Vec::new(), hooks, images: Vec::new() }
    }

    /// A task of the same run. Has no files of its own.
    pub fn task(&self) -> Bench {
        let control = Arc::new(Control::default());
        let modules = self.modules.for_task(&control);
        Bench { dir: self.dir.join("none"), control, modules, log: Vec::new(), hooks: self.hooks.clone(), images: Vec::new() }
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    pub fn put(&self, name: &str, content: impl AsRef<[u8]>) {
        std::fs::write(self.path(name), content).unwrap();
    }

    pub fn text(&self, name: &str) -> String {
        std::fs::read_to_string(self.path(name)).unwrap()
    }

    /// Runs a step. `@name` in `path` and `to` is a path in the test folder.
    pub fn run(&mut self, kind: &str, mut params: Json) -> Result<Reply, Fault> {
        for key in ["path", "to"] {
            if let Some(name) = params[key].as_str().and_then(|p| p.strip_prefix('@')) {
                params[key] = json!(self.dir.join(name));
            }
        }
        let call = modules::build(kind, params.as_object().unwrap())?;
        let log = &mut self.log;
        self.modules.run(&call, &self.images, &mut |_, line| log.push(line))
    }

    pub fn ok(&mut self, kind: &str, params: Json) -> Reply {
        match self.run(kind, params) {
            Ok(Reply { failure: Some(e), .. }) | Err(Fault::Failed(e)) => panic!("{kind}: {e}"),
            Ok(reply) => reply,
            Err(Fault::Stopped) => panic!("{kind}: stopped"),
        }
    }

    pub fn fail(&mut self, kind: &str, params: Json, expected: &str) {
        match self.run(kind, params.clone()) {
            Ok(Reply { failure: Some(e), .. }) | Err(Fault::Failed(e)) => assert!(e.contains(expected), "{kind} {params}: {e}"),
            Ok(reply) => panic!("{kind} {params} worked: {}", reply.message),
            Err(Fault::Stopped) => panic!("{kind}: stopped"),
        }
    }

    /// Files left over from unfinished operations.
    pub fn leftovers(&self) -> usize {
        fn count(dir: &Path) -> usize {
            let entries = std::fs::read_dir(dir).unwrap().flatten();
            entries.map(|e| if e.file_type().unwrap().is_dir() { count(&e.path()) } else { e.file_name().to_string_lossy().ends_with(".mmtmp") as usize }).sum()
        }
        count(&self.dir)
    }
}

impl Drop for Bench {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

pub fn value(reply: &Reply, key: &str) -> Value {
    reply.values.iter().find(|(k, _)| *k == key).unwrap_or_else(|| panic!("no {key}")).1.clone()
}

pub fn result(reply: &Reply) -> String {
    value(reply, "result").to_text().into_owned()
}

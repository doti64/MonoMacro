//! Discord webhooks of the user. Whoever knows the address of a webhook can
//! post with it, so addresses are encrypted for the Windows account and never
//! leave this module except to send a message. Macros only contain the id.

use base64::prelude::{Engine, BASE64_STANDARD};
use monomacro_core::store::atomic_write;
use monomacro_core::util::{new_id, take_chars};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use url::Url;
use windows_sys::Win32::Foundation::LocalFree;
use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB};

const HOSTS: &[&str] = &["discord.com", "ptb.discord.com", "canary.discord.com", "discordapp.com"];
const MAX_WEBHOOKS: usize = 100;

/// What the interface may know.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Webhook {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Serialize, Deserialize)]
struct Entry {
    id: String,
    name: String,
    /// Encrypted address, base64.
    secret: String,
}

pub struct Webhooks {
    file: PathBuf,
    entries: Mutex<Vec<Entry>>,
    /// Why the file could not be read. It is not overwritten then.
    broken: Option<String>,
}

impl Webhooks {
    pub fn open(folder: &Path) -> Webhooks {
        let file = folder.join("webhooks.json");
        let (entries, broken) = match std::fs::read(&file) {
            Ok(bytes) => match serde_json::from_slice(&bytes) {
                Ok(entries) => (entries, None),
                Err(e) => (Vec::new(), Some(format!("The stored webhooks in {} cannot be read: {e}.", file.display()))),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (Vec::new(), None),
            Err(e) => (Vec::new(), Some(format!("The stored webhooks in {} cannot be read: {e}.", file.display()))),
        };
        Webhooks { file, entries: Mutex::new(entries), broken }
    }

    pub fn list(&self) -> Vec<Webhook> {
        self.entries.lock().iter().map(|e| Webhook { id: e.id.clone(), name: e.name.clone() }).collect()
    }

    fn change<T>(&self, change: impl FnOnce(&mut Vec<Entry>) -> Result<T, String>) -> Result<T, String> {
        if let Some(problem) = &self.broken {
            return Err(problem.clone());
        }
        let mut entries = self.entries.lock();
        let mut next = entries.clone();
        let result = change(&mut next)?;
        atomic_write(&self.file, &serde_json::to_vec_pretty(&next).map_err(|e| e.to_string())?)?;
        *entries = next;
        Ok(result)
    }

    /// Adds a webhook. One with the same name gets the new address and keeps its id.
    pub fn save(&self, name: &str, address: &str) -> Result<Webhook, String> {
        let name = take_chars(name.trim(), 60);
        if name.is_empty() {
            return Err("Enter a name for the webhook.".into());
        }
        let url = check(address)?;
        let secret = BASE64_STANDARD.encode(protect(url.as_str().as_bytes())?);
        self.change(|entries| {
            if let Some(entry) = entries.iter_mut().find(|e| e.name.to_lowercase() == name.to_lowercase()) {
                entry.secret = secret;
                return Ok(Webhook { id: entry.id.clone(), name: entry.name.clone() });
            }
            if entries.len() >= MAX_WEBHOOKS {
                return Err(format!("At most {MAX_WEBHOOKS} webhooks can be stored."));
            }
            let id = new_id("hook");
            entries.push(Entry { id: id.clone(), name: name.clone(), secret });
            Ok(Webhook { id, name })
        })
    }

    pub fn remove(&self, id: &str) -> Result<(), String> {
        self.change(|entries| {
            entries.retain(|e| e.id != id);
            Ok(())
        })
    }

    pub fn address(&self, id: &str) -> Result<Url, String> {
        let entry = self.entries.lock().iter().find(|e| e.id == id).cloned();
        let entry = entry.ok_or("The webhook of this step is not set up on this computer. Add it under Settings > Discord webhooks and choose it in the step.")?;
        let failed = || format!("The address of the webhook \"{}\" cannot be decrypted. It belongs to another Windows account. Enter it again under Settings > Discord webhooks.", entry.name);
        let bytes = BASE64_STANDARD.decode(&entry.secret).ok().and_then(|b| unprotect(&b)).ok_or_else(failed)?;
        check(std::str::from_utf8(&bytes).map_err(|_| failed())?)
    }
}

/// Only accepts addresses that Discord creates. Messages never repeat the address.
fn check(address: &str) -> Result<Url, String> {
    let bad = "This is not the address of a Discord webhook. It looks like https://discord.com/api/webhooks/123/abc.";
    let mut url = Url::parse(address.trim()).map_err(|_| bad)?;
    let plain = url.scheme() == "https" && url.port().is_none() && url.username().is_empty() && url.password().is_none();
    let path: Vec<&str> = url.path().trim_end_matches('/').split('/').skip(1).collect();
    let rest = match path[..] {
        ["api", "webhooks", ..] => &path[2..],
        ["api", version, "webhooks", ..] if version.strip_prefix('v').is_some_and(|v| v.parse::<u8>().is_ok()) => &path[3..],
        _ => return Err(bad.into()),
    };
    let ok = matches!(rest, [id, token] if !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())
        && !token.is_empty() && token.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b)));
    if !plain || !ok || !HOSTS.contains(&url.host_str().unwrap_or_default()) {
        return Err(bad.into());
    }
    let path = url.path().trim_end_matches('/').to_owned();
    url.set_path(&path);
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

type Crypt = unsafe fn(&CRYPT_INTEGER_BLOB, &mut CRYPT_INTEGER_BLOB) -> i32;

fn crypt(data: &[u8], run: Crypt) -> Option<Vec<u8>> {
    let input = CRYPT_INTEGER_BLOB { cbData: data.len().try_into().ok()?, pbData: data.as_ptr().cast_mut() };
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
    // SAFETY: Windows only reads the input. The output is copied and freed once.
    unsafe {
        if run(&input, &mut output) == 0 || output.pbData.is_null() {
            return None;
        }
        let bytes = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        std::ptr::write_bytes(output.pbData, 0, output.cbData as usize);
        LocalFree(output.pbData.cast());
        Some(bytes)
    }
}

/// Encrypts with a key that Windows keeps for the current user.
fn protect(data: &[u8]) -> Result<Vec<u8>, String> {
    crypt(data, |i, o| unsafe { CryptProtectData(i, null(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, o) })
        .ok_or_else(|| format!("Windows could not encrypt the address: {}", std::io::Error::last_os_error()))
}

fn unprotect(data: &[u8]) -> Option<Vec<u8>> {
    crypt(data, |i, o| unsafe { CryptUnprotectData(i, null_mut(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, o) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_discord_addresses() {
        for ok in ["https://discord.com/api/webhooks/123/aB-_9", " https://ptb.discord.com/api/v10/webhooks/1/a/?wait=true#x "] {
            assert!(check(ok).unwrap().query().is_none(), "{ok}");
        }
        for bad in [
            "", "http://discord.com/api/webhooks/1/a", "https://discord.com.evil.net/api/webhooks/1/a", "https://evil.net/discord.com/api/webhooks/1/a", "https://discord.com@evil.net/api/webhooks/1/a",
            "https://discord.com:444/api/webhooks/1/a", "https://discord.com/api/webhooks/1", "https://discord.com/api/webhooks/x/a", "https://discord.com/api/webhooks/1/a/messages", "https://discord.com/api/webhooks/1/a%2f..",
            "https://discord.com/api/channels/1/a",
        ] {
            let e = check(bad).unwrap_err();
            assert!(e.contains("not the address"), "{bad}");
        }
    }

    #[test]
    fn addresses_are_stored_encrypted() {
        let dir = std::env::temp_dir().join(format!("monomacro-hooks-{}", std::process::id()));
        let hooks = Webhooks::open(&dir);
        let url = "https://discord.com/api/webhooks/123/SecretToken";
        let hook = hooks.save(" Main ", url).unwrap();
        assert_eq!(hooks.address(&hook.id).unwrap().as_str(), url);
        let file = std::fs::read_to_string(dir.join("webhooks.json")).unwrap();
        assert!(!file.contains("SecretToken") && !file.contains("discord.com") && !file.contains(&BASE64_STANDARD.encode(url)), "{file}");
        // The same name replaces the address, steps keep working.
        let again = hooks.save("main", "https://discord.com/api/webhooks/123/Other").unwrap();
        assert_eq!(again, hook);
        let reopened = Webhooks::open(&dir);
        assert!(reopened.address(&hook.id).unwrap().as_str().ends_with("Other"));
        assert_eq!(reopened.list(), [hook.clone()]);
        // A key of another account
        std::fs::write(dir.join("webhooks.json"), r#"[{"id":"a","name":"A","secret":"AAAA"}]"#).unwrap();
        assert!(Webhooks::open(&dir).address("a").unwrap_err().contains("cannot be decrypted"));
        // A damaged file is kept.
        std::fs::write(dir.join("webhooks.json"), "{").unwrap();
        assert!(Webhooks::open(&dir).save("x", url).is_err());
        assert_eq!(std::fs::read_to_string(dir.join("webhooks.json")).unwrap(), "{");
        reopened.remove(&hook.id).unwrap();
        assert!(reopened.address(&hook.id).unwrap_err().contains("not set up"));
        std::fs::remove_dir_all(dir).unwrap();
    }
}

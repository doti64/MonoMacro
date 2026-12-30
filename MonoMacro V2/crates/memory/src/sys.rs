//! The only file that asks Windows about other processes. Nothing outside of it
//! gets a raw handle, and there are only two kinds for processes: [`LOOK`]
//! tells which program a process is, [`READ`] also reads its memory. Neither
//! can write, start threads or change anything in the process, whatever code
//! is added elsewhere. A test keeps it that way.

use std::io::{Error, Result};
use std::mem::size_of;
use std::ptr::null_mut;
use windows_sys::Win32::Foundation::{CloseHandle, ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER, ERROR_NO_MORE_FILES, FILETIME, HANDLE, INVALID_HANDLE_VALUE, WAIT_TIMEOUT};
use windows_sys::Win32::System::Diagnostics::Debug::ReadProcessMemory;
use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
use windows_sys::Win32::System::Memory::{
    VirtualQueryEx, MEMORY_BASIC_INFORMATION, MEM_COMMIT, PAGE_EXECUTE_READ, PAGE_EXECUTE_READWRITE, PAGE_EXECUTE_WRITECOPY, PAGE_GUARD, PAGE_READONLY, PAGE_READWRITE,
    PAGE_WRITECOPY,
};
use windows_sys::Win32::System::ProcessStatus::{K32EnumProcessModulesEx, K32GetModuleBaseNameW, K32GetModuleInformation, LIST_MODULES_32BIT, LIST_MODULES_DEFAULT, MODULEINFO};
use windows_sys::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows_sys::Win32::System::Threading::{
    GetProcessTimes, IsWow64Process, OpenProcess, QueryFullProcessImageNameW, WaitForSingleObject, PROCESS_NAME_WIN32, PROCESS_QUERY_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_SYNCHRONIZE, PROCESS_VM_READ,
};

const LOOK: u32 = PROCESS_QUERY_LIMITED_INFORMATION;
const READ: u32 = PROCESS_QUERY_INFORMATION | PROCESS_VM_READ | PROCESS_SYNCHRONIZE;

const READABLE: u32 = PAGE_READONLY | PAGE_READWRITE | PAGE_WRITECOPY | PAGE_EXECUTE_READ | PAGE_EXECUTE_READWRITE | PAGE_EXECUTE_WRITECOPY;

/// More program files than any process loads.
const MAX_MODULES: usize = 16_384;

pub struct Handle(HANDLE);

// Windows lets every thread use a process handle.
unsafe impl Send for Handle {}
unsafe impl Sync for Handle {}

impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

fn check(ok: i32) -> Result<()> {
    if ok == 0 { Err(Error::last_os_error()) } else { Ok(()) }
}

pub fn is_denied(e: &Error) -> bool {
    e.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32)
}

/// The error of [`look`] and [`read_only`] for an id that no process has any more.
pub fn is_gone(e: &Error) -> bool {
    e.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32)
}

fn text(buffer: &[u16]) -> String {
    String::from_utf16_lossy(buffer.split(|c| *c == 0).next().unwrap_or_default())
}

/// Ids and file names of all processes.
pub fn processes() -> Result<Vec<(u32, String)>> {
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(Error::last_os_error());
    }
    let snapshot = Handle(snapshot);
    let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
    let mut out = Vec::new();
    let mut more = unsafe { Process32FirstW(snapshot.0, &mut entry) };
    while more != 0 {
        out.push((entry.th32ProcessID, text(&entry.szExeFile)));
        more = unsafe { Process32NextW(snapshot.0, &mut entry) };
    }
    let end = Error::last_os_error();
    if end.raw_os_error() == Some(ERROR_NO_MORE_FILES as i32) { Ok(out) } else { Err(end) }
}

/// Which signed-in user a process belongs to. Services have a session of their own.
pub fn session(pid: u32) -> Option<u32> {
    let mut session = 0;
    (unsafe { ProcessIdToSessionId(pid, &mut session) } != 0).then_some(session)
}

fn open(pid: u32, rights: u32) -> Result<Handle> {
    let handle = unsafe { OpenProcess(rights, 0, pid) };
    if handle.is_null() { Err(Error::last_os_error()) } else { Ok(Handle(handle)) }
}

/// Enough to tell which program it is, but not to read its memory. While this
/// handle exists, Windows does not give the id to another process.
pub fn look(pid: u32) -> Result<Handle> {
    open(pid, LOOK)
}

/// Only after the program was found to be approved.
pub fn read_only(pid: u32) -> Result<Handle> {
    open(pid, READ)
}

pub struct Module {
    pub name: String,
    pub base: u64,
    pub size: u64,
}

impl Handle {
    /// Full path of the program.
    pub fn path(&self) -> Result<String> {
        let mut buffer = vec![0u16; 32_768];
        let mut length = buffer.len() as u32;
        check(unsafe { QueryFullProcessImageNameW(self.0, PROCESS_NAME_WIN32, buffer.as_mut_ptr(), &mut length) })?;
        Ok(String::from_utf16_lossy(&buffer[..length as usize]))
    }

    /// When the process was started; later is larger.
    pub fn started(&self) -> Result<u64> {
        let mut times = [FILETIME::default(); 4];
        let [created, exited, kernel, user] = &mut times;
        check(unsafe { GetProcessTimes(self.0, created, exited, kernel, user) })?;
        Ok(u64::from(times[0].dwHighDateTime) << 32 | u64::from(times[0].dwLowDateTime))
    }

    /// Whether it is a 32-bit program on 64-bit Windows.
    pub fn is_32_bit(&self) -> Result<bool> {
        let mut wow64 = 0;
        check(unsafe { IsWow64Process(self.0, &mut wow64) })?;
        Ok(wow64 != 0 || cfg!(target_pointer_width = "32"))
    }

    pub fn is_running(&self) -> bool {
        unsafe { WaitForSingleObject(self.0, 0) == WAIT_TIMEOUT }
    }

    /// How many bytes can be read from here without a gap, at most `length`.
    /// Asking first matters: reading a guard page would remove its protection,
    /// which changes how the program behaves.
    pub fn readable(&self, address: u64, length: usize) -> usize {
        let mut found = 0;
        while found < length {
            let at = address + found as u64;
            let mut info = MEMORY_BASIC_INFORMATION::default();
            let Ok(place) = usize::try_from(at) else { break };
            let size = unsafe { VirtualQueryEx(self.0, place as *const _, &mut info, size_of::<MEMORY_BASIC_INFORMATION>()) };
            if size == 0 || info.State != MEM_COMMIT || info.Protect & PAGE_GUARD != 0 || info.Protect & READABLE == 0 {
                break;
            }
            let end = (info.BaseAddress as u64).saturating_add(info.RegionSize as u64);
            match end.checked_sub(at) {
                Some(more) if more > 0 => found += more.min((length - found) as u64) as usize,
                _ => break,
            }
        }
        found
    }

    /// Copies memory of the process, all of `length` or nothing.
    pub fn read(&self, address: u64, length: usize) -> Result<Vec<u8>> {
        let place = usize::try_from(address).map_err(Error::other)?;
        let mut buffer = vec![0u8; length];
        let mut done = 0;
        check(unsafe { ReadProcessMemory(self.0, place as *const _, buffer.as_mut_ptr().cast(), length, &mut done) })?;
        if done == length { Ok(buffer) } else { Err(Error::other("incomplete")) }
    }

    /// The program files that the process has loaded, its own first.
    pub fn modules(&self, is_32_bit: bool) -> Result<Vec<Module>> {
        let filter = if is_32_bit { LIST_MODULES_32BIT } else { LIST_MODULES_DEFAULT };
        let mut handles = vec![null_mut(); 512];
        loop {
            let room = (handles.len() * size_of::<HANDLE>()) as u32;
            let mut needed = 0;
            check(unsafe { K32EnumProcessModulesEx(self.0, handles.as_mut_ptr(), room, &mut needed, filter) })?;
            let count = needed as usize / size_of::<HANDLE>();
            if count <= handles.len() {
                handles.truncate(count);
                break;
            }
            if count > MAX_MODULES {
                return Err(Error::other("too many modules"));
            }
            handles.resize(count + 16, null_mut());
        }
        let mut out = Vec::with_capacity(handles.len());
        for module in handles {
            let mut name = [0u16; 512];
            let mut info = MODULEINFO::default();
            let named = unsafe { K32GetModuleBaseNameW(self.0, module, name.as_mut_ptr(), name.len() as u32) } != 0;
            // It may have been unloaded in the meantime.
            if named && unsafe { K32GetModuleInformation(self.0, module, &mut info, size_of::<MODULEINFO>() as u32) } != 0 {
                out.push(Module { name: text(&name), base: info.lpBaseOfDll as u64, size: info.SizeOfImage.into() });
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    /// The promise of this crate. If this fails, the change does not belong here.
    #[test]
    fn nothing_can_change_another_process() {
        assert_eq!(super::READ, 0x0400 | 0x0010 | 0x0010_0000);
        let folder = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        // In two parts, so that this list does not find itself.
        let forbidden = [
            ("WriteProcess", "Memory"), ("Virtual", "AllocEx"), ("Virtual", "ProtectEx"), ("Virtual", "FreeEx"), ("Create", "RemoteThread"), ("SetThread", "Context"), ("SetWindows", "HookEx"),
            ("QueueUser", "APC"), ("PROCESS_VM_", "WRITE"), ("PROCESS_VM_", "OPERATION"), ("PROCESS_ALL_", "ACCESS"), ("PROCESS_CREATE_", "THREAD"), ("PROCESS_DUP_", "HANDLE"),
            ("AdjustToken", "Privileges"), ("SeDebug", "Privilege"), ("DebugActive", "Process"), ("NtWrite", "Virtual"), ("LoadLib", "rary"), ("GetProc", "Address"),
        ];
        for file in std::fs::read_dir(folder).unwrap() {
            let path = file.unwrap().path();
            let source = std::fs::read_to_string(&path).unwrap();
            for (a, b) in forbidden {
                assert!(!source.contains(&format!("{a}{b}")), "{a}{b} in {}", path.display());
            }
            // Only this file talks to Windows.
            if path.file_name().unwrap() != "sys.rs" {
                assert!(!source.contains("windows_sys") && !source.contains("unsafe"), "{}", path.display());
            }
        }
    }
}

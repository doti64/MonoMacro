use std::fmt;

/// Why memory could not be read. The texts are shown to the user.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Error {
    /// The user has not turned memory access on.
    Disabled,
    /// The user has not approved this application.
    NotApproved(String),
    /// A program has the name of an approved one, but is another file.
    Elsewhere(String),
    /// MonoMacro never reads itself: it knows the addresses of webhooks.
    Own,
    NotRunning(String),
    Several { app: String, count: usize },
    /// Windows refuses. There is no attempt to get around this.
    Denied(String),
    /// It has ended since it was selected.
    Ended(String),
    NoProcess(String),
    NoMonitor(String),
    MonitorStopped(String),
    NoModule { app: String, module: String },
    OutsideModule { module: String },
    OutsideProcess(u64),
    Unreadable(u64),
    NotANumber(u64),
    TooMany { what: &'static str, limit: usize },
    /// Something else that Windows reports.
    System(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        use Error::*;
        match self {
            Disabled => write!(f, "Macros may not read the memory of other programs. Turn on memory access under Settings > Memory access."),
            NotApproved(app) => write!(f, "Macros may not read the memory of {app}. Approve the application under Settings > Memory access."),
            Elsewhere(app) => write!(f, "A program named {app} is running, but not from the approved file. Approve its file under Settings > Memory access."),
            Own => write!(f, "Macros cannot read the memory of MonoMacro itself."),
            NotRunning(app) => write!(f, "{app} is not running."),
            Several { app, count } => write!(f, "{app} is running {count} times. Choose the newest or oldest one in this step, or close the others."),
            Denied(app) => write!(f, "Windows does not let MonoMacro read {app}. The program is protected or runs as administrator."),
            Ended(app) => write!(f, "{app} has ended. Select the process again."),
            NoProcess(name) => write!(f, "No process is selected as \"{name}\". Add \"Select process\" before this step."),
            NoMonitor(name) => write!(f, "There is no memory monitor \"{name}\". Add \"Start memory monitor\" before this step."),
            MonitorStopped(name) => write!(f, "The memory monitor \"{name}\" was stopped."),
            NoModule { app, module } => write!(f, "{app} has not loaded {module}."),
            OutsideModule { module } => write!(f, "The address is behind the end of {module}."),
            OutsideProcess(at) => write!(f, "The address 0x{at:X} is outside the memory of the program."),
            Unreadable(at) => write!(f, "There is nothing to read at 0x{at:X}. The address is wrong or no longer in use."),
            NotANumber(at) => write!(f, "The bytes at 0x{at:X} are not a usable number of this type. Check the address and the data type."),
            TooMany { what, limit } => write!(f, "A macro can have at most {limit} {what} at the same time."),
            System(message) => write!(f, "Windows reported a problem: {message}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<Error> for String {
    fn from(e: Error) -> String {
        e.to_string()
    }
}

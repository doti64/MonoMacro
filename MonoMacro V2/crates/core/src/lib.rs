//! Platform-independent heart of MonoMacro.
//!
//! * [`model`] / [`io`] / [`store`]: documents, the `.mmacro` format, the library on disk
//! * [`actions`] / [`expr`] / [`validate`]: what steps mean and whether they can run
//! * [`program`] / [`engine`] / [`debugger`]: compiling and executing a macro
//! * [`recorder`]: turning raw input into steps

pub mod access;
pub mod actions;
pub mod condition;
pub mod control;
pub mod debugger;
pub mod engine;
pub mod expr;
pub mod flow;
pub mod io;
pub mod keys;
pub mod model;
pub mod modules;
pub mod picture;
pub mod program;
pub mod recorder;
pub mod store;
pub mod tags;
pub mod tasks;
pub mod templates;
pub mod util;
pub mod validate;

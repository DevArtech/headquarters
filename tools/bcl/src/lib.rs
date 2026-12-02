//! billion-context-lite (bcl): a loopback proxy between Headquarters' brains and their APIs.
//! Phase 3 (behind `--fold`) folds old exchanges into summaries and elides old tool-result images (fold.rs).
//! Phase 1 is a pure pass-through with measurement; phase 2 adds stale tool-output elision (behind `--elide`), the
//! fold store and the `bcl_recall` MCP tool. See docs/research/billion-context-lite.md.

pub mod adapters;
pub mod config;
pub mod elide;
pub mod fold;
pub mod keyscan;
pub mod log;
pub mod proxy;
pub mod recall;
pub mod session;
pub mod store;
pub mod usage;
pub mod ws;

//! The fold store: the originals of elided tool output, in SQLite, so `bcl_recall` can give them back and so an
//! elision stays the same across requests and restarts (the stub is kept beside the original).
//!
//! One row per elided version of a tool result, keyed by conversation key + tool call id + content hash: a result whose
//! content changed gets a row of its own and never touches an earlier version's, so every recall id and stub already
//! handed out stays valid, and the same content coming back reuses its stub byte for byte. Fold numbers (`F<n>`) come
//! from one store-wide counter that never goes back (the `meta` row `next_no`), so a number is never given twice, even
//! after pruning, and a number's order is the order folds were saved in. A fold is read only by its own session (the
//! HQ channel). Originals are never logged. The file is made mode 0600.
//!
//! **The cap is a hard limit on the disk.** After each save, if the file (with its WAL) is over the byte cap or the
//! table over its row cap, the oldest folds *older than that batch* and *not held* (below) are deleted until the data
//! is under 90% of the cap,
//! the free pages are given back (`auto_vacuum=INCREMENTAL`, set when the file is made, and `incremental_vacuum`; a full
//! `VACUUM` when still over) and the WAL is truncated. Then the file itself is measured again (pages and WAL); while it
//! is still over, older folds keep going, and once none is left, so do the pruned-numbers rows of channels with no
//! folds. If it still doesn't fit, the batch itself is deleted and the save fails ([`TOO_LARGE`]): the caller forwards
//! the original request. A batch is never pruned to make room for itself. If after that the file is *still* over (or
//! anything in this cleanup fails), the store is [`broken`](Store::broken): the caller stops using it, and every request
//! goes as it came.
//!
//! **Held folds are never pruned.** Every fold has a creation time and a held time (`used`): set when it is made and
//! again whenever a request is checked to carry it ([`Store::hold`]). Only folds whose held time is older than the
//! grace window ([`DEFAULT_GRACE_MS`], 15 minutes, far longer than any request) may be pruned, so a request checked
//! to name only folds in the store is never sent with a fold pruned under it by another request. When the cap can't be
//! met without pruning inside the window, the *new* batch is refused instead ([`TOO_LARGE`]). At open, no request of
//! this process can hold anything yet, so the open prunes without the window; if even then the store can't be brought
//! under its cap, the open fails with [`OVER_CAP`] and the caller does without the store.
//!
//! The cap itself has a floor, [`MIN_CAP_BYTES`] (8 MiB), applied where the configuration is read.

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// One elision, as a conversation needs it on every later request.
#[derive(Debug, Clone, PartialEq)]
pub struct Sticky {
    pub fold_no: i64,
    pub stub: String,
}

/// A conversation's elisions, by (tool call id, content hash).
pub type Stickies = HashMap<(String, [u8; 32]), Sticky>;

/// A new elision to save. Its stub is made by the save, once its number is known.
pub struct NewFold<'a> {
    pub call_id: &'a str,
    pub hash: [u8; 32],
    pub turn: usize,
    pub original: &'a str,
}

/// What a recall finds.
#[derive(Debug, PartialEq)]
pub enum Found {
    Original {
        turn: i64,
        text: String,
    },
    /// numbered once in this session, and since pruned to keep the store under its cap
    Pruned,
    Missing,
}

/// The error of a save that can't fit under the cap even with every older fold gone (a fixed text).
pub const TOO_LARGE: &str = "fold batch larger than the store's cap";

/// The error of an open that can't bring the store under its cap (a fixed text): the store isn't used.
pub const OVER_CAP: &str = "fold store over its cap";

/// The smallest cap bcl runs with: a configured cap below it is raised to it (config.rs), and logged once.
pub const MIN_CAP_BYTES: u64 = 8 << 20;

/// How long a fold made or held by a request is kept from pruning: far longer than any request.
pub const DEFAULT_GRACE_MS: i64 = 15 * 60 * 1000;

pub struct Store {
    conn: Connection,
    path: PathBuf,
    cap_bytes: u64,
    max_rows: u64,
    grace_ms: i64,
    /// the store can no longer promise its cap (a cleanup failed, or it is still over after one): don't use it
    broken: bool,
}

pub const DEFAULT_CAP_BYTES: u64 = 2 << 30;
pub const DEFAULT_MAX_ROWS: u64 = 1_000_000;

/// The bytes a row takes besides its text, at a guess (keys, numbers, the hash, the index entries).
const ROW_OVERHEAD: u64 = 160;

fn now_ms() -> i64 {
    #[cfg(test)]
    if let Some(t) = CLOCK.with(|c| c.get()) {
        return t;
    }
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn with_ext(path: &Path, ext: &str) -> PathBuf {
    let mut p = path.as_os_str().to_owned();
    p.push(ext);
    PathBuf::from(p)
}

impl Store {
    /// Open (or make) the store at `path`, its folder too. The file and its WAL companions are mode 0600.
    pub fn open(path: &Path, cap_bytes: u64) -> Result<Store, String> {
        Store::open_with(path, cap_bytes, DEFAULT_MAX_ROWS)
    }

    pub fn open_with(path: &Path, cap_bytes: u64, max_rows: u64) -> Result<Store, String> {
        if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir).map_err(|e| format!("fold store folder: {}", e.kind()))?;
        }
        // made 0600 before SQLite opens it; SQLite gives -wal and -shm the main file's mode
        let mut oo = std::fs::OpenOptions::new();
        oo.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            oo.mode(0o600);
        }
        oo.open(path).map_err(|e| format!("fold store file: {}", e.kind()))?;
        restrict(path);
        let conn = Connection::open(path).map_err(|e| format!("fold store: {}", sql_kind(&e)))?;
        // before any table exists (a new file), so freed pages can be given back to the disk; a no-op on an old file
        conn.execute_batch("PRAGMA auto_vacuum=INCREMENTAL;").map_err(|e| format!("fold store: {}", sql_kind(&e)))?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=NORMAL;
             PRAGMA busy_timeout=5000;
             CREATE TABLE IF NOT EXISTS folds (
               session TEXT NOT NULL,
               fold_no INTEGER NOT NULL,
               conv TEXT NOT NULL,
               call_id TEXT NOT NULL,
               hash BLOB NOT NULL,
               turn INTEGER NOT NULL,
               stub TEXT NOT NULL,
               original TEXT,
               bytes INTEGER NOT NULL,
               created INTEGER NOT NULL,
               used INTEGER NOT NULL DEFAULT 0,
               PRIMARY KEY (session, fold_no)
             );
             CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS pruned (session TEXT PRIMARY KEY, upto INTEGER NOT NULL);
             DROP INDEX IF EXISTS folds_by_call;
             DROP INDEX IF EXISTS folds_by_age;
             DROP INDEX IF EXISTS folds_by_created;
             CREATE UNIQUE INDEX IF NOT EXISTS folds_by_version ON folds(conv, call_id, hash);
             CREATE INDEX IF NOT EXISTS folds_by_no ON folds(fold_no);",
        )
        .map_err(|e| format!("fold store schema: {}", sql_kind(&e)))?;
        migrate(&conn).map_err(|e| format!("fold store schema: {}", sql_kind(&e)))?;
        for ext in ["-wal", "-shm"] {
            restrict(&with_ext(path, ext));
        }
        let mut s = Store { conn, path: path.to_path_buf(), cap_bytes, max_rows: max_rows.max(1), grace_ms: DEFAULT_GRACE_MS, broken: false };
        // another process (an earlier bcl still draining) may hold folds, so the grace window applies at open too.
        // A store that can't be brought under its cap without touching held folds isn't used at all (fail open).
        let cutoff = now_ms().saturating_sub(s.grace_ms);
        match s.enforce(i64::MAX, cutoff) {
            Ok(true) => Ok(s),
            _ => Err(OVER_CAP.into()),
        }
    }

    /// The grace window, in milliseconds (default [`DEFAULT_GRACE_MS`]): a fold made or held within it is never pruned.
    pub fn set_grace_ms(&mut self, ms: i64) {
        self.grace_ms = ms.max(0);
    }

    /// True once the store can't promise its cap: the caller must stop using it.
    pub fn broken(&self) -> bool {
        self.broken
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// The store's size on the disk now: the file and its WAL.
    pub fn disk_bytes(&self) -> u64 {
        let len = |p: &Path| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
        len(&self.path) + len(&with_ext(&self.path, "-wal"))
    }

    /// The size the cap is held against: the database's pages (or the file, if larger) plus the WAL.
    fn file_bytes(&self) -> Result<u64, String> {
        let pages = self.pragma("page_count")? * self.pragma("page_size")?;
        let len = |p: &Path| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
        Ok(pages.max(len(&self.path)) + len(&with_ext(&self.path, "-wal")))
    }

    pub fn rows(&self) -> Result<u64, String> {
        self.conn.query_row("SELECT COUNT(*) FROM folds", [], |r| r.get::<_, i64>(0)).map(|n| n.max(0) as u64).map_err(|e| sql_kind(&e))
    }

    /// Every elision of a conversation, by (tool call id, content hash).
    pub fn stickies(&self, conv: &str) -> Result<Stickies, String> {
        let mut st = self.conn.prepare_cached("SELECT call_id, hash, fold_no, stub FROM folds WHERE conv = ?1").map_err(|e| sql_kind(&e))?;
        let rows = st
            .query_map(params![conv], |r| {
                let h: Vec<u8> = r.get(1)?;
                let mut hash = [0u8; 32];
                if h.len() == 32 {
                    hash.copy_from_slice(&h);
                }
                Ok(((r.get::<_, String>(0)?, hash), Sticky { fold_no: r.get(2)?, stub: r.get(3)? }))
            })
            .map_err(|e| sql_kind(&e))?;
        rows.collect::<Result<HashMap<_, _>, _>>().map_err(|e| sql_kind(&e))
    }

    /// The next fold number: never one given before, in any session, even if its fold was pruned since.
    pub fn next_no(&self) -> Result<i64, String> {
        self.conn
            .query_row("SELECT v FROM meta WHERE k = 'next_no'", [], |r| r.get::<_, i64>(0))
            .optional()
            .map(|n| n.unwrap_or(1).max(1))
            .map_err(|e| sql_kind(&e))
    }

    /// True if every one of these fold numbers is the session's and its original is in the store now.
    pub fn has_all(&self, session: &str, nos: &[i64]) -> Result<bool, String> {
        let mut st = self.conn.prepare_cached("SELECT 1 FROM folds WHERE session = ?1 AND fold_no = ?2 AND original IS NOT NULL").map_err(|e| sql_kind(&e))?;
        for &n in nos {
            if !st.exists(params![session, n]).map_err(|e| sql_kind(&e))? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// As [`has_all`](Store::has_all), and then every one of them is held: not pruned for the grace window from now, so
    /// a request checked here never goes with a fold pruned under it. One transaction, so another process's prune
    /// can't come between the check and the hold.
    pub fn hold(&mut self, session: &str, nos: &[i64]) -> Result<bool, String> {
        let now = now_ms();
        // a fold held lately (within a third of the window) isn't written again: at least two thirds of it are left
        let stale = now.saturating_sub(self.grace_ms / 3);
        if self.broken {
            return Err(OVER_CAP.into());
        }
        let mut wrote = false;
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e| sql_kind(&e))?;
        {
            let mut has = tx.prepare_cached("SELECT used FROM folds WHERE session = ?1 AND fold_no = ?2 AND original IS NOT NULL").map_err(|e| sql_kind(&e))?;
            let mut touch = tx.prepare_cached("UPDATE folds SET used = ?3 WHERE session = ?1 AND fold_no = ?2").map_err(|e| sql_kind(&e))?;
            for &n in nos {
                match has.query_row(params![session, n], |r| r.get::<_, i64>(0)).optional().map_err(|e| sql_kind(&e))? {
                    None => return Ok(false), // rolled back on drop: nothing held
                    Some(used) if used < stale => {
                        touch.execute(params![session, n, now]).map_err(|e| sql_kind(&e))?;
                        wrote = true;
                    }
                    Some(_) => {}
                }
            }
        }
        tx.commit().map_err(|e| sql_kind(&e))?;
        // the hold's writes are in the WAL, which the cap counts: give it back when that put the file over. Any error
        // here leaves the cap unproven, so the store stops being used (every later hold and save fails open).
        let under = match self.under_caps() {
            Ok(u) => u,
            Err(e) => {
                self.broken = true;
                return Err(e);
            }
        };
        if wrote && !under {
            let cutoff = now.saturating_sub(self.grace_ms);
            let fits = self.checkpoint().and_then(|_| if self.under_caps()? { Ok(true) } else { self.enforce(i64::MAX, cutoff) });
            if fits != Ok(true) {
                self.broken = true;
                return Err(OVER_CAP.into());
            }
        }
        Ok(true)
    }

    /// Save a batch in one transaction, numbered from the store's counter, all or none; `stub(no, fold)` makes each
    /// stub once its number is known. A version already saved (the same conversation, call id and hash) is an error
    /// rather than a second number. Then the store is brought under its caps by pruning only folds older than the
    /// batch and not held within the grace window; if that can't be done, the batch is deleted again and the error is
    /// [`TOO_LARGE`]. A batch that plainly can't fit (its text alone over the cap, or more folds than the row cap) is
    /// refused before anything is written. If the cap enforcement after the commit errors, the batch is failed the same
    /// way; if the cleanup itself fails, or the file is still over the cap after it, the store is [`broken`](Store::broken).
    pub fn save(&mut self, session: &str, conv: &str, folds: &[NewFold], stub: impl Fn(i64, &NewFold) -> String) -> Result<Vec<Sticky>, String> {
        if folds.is_empty() {
            return Ok(vec![]);
        }
        if self.broken {
            return Err(OVER_CAP.into());
        }
        if folds.len() as u64 > self.max_rows {
            return Err(TOO_LARGE.into());
        }
        // the data that is there now (the WAL and free pages are given back by the enforcement)
        let (size, cutoff) = (self.used_bytes()?, now_ms().saturating_sub(self.grace_ms));
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e| sql_kind(&e))?;
        let first =
            tx.query_row("SELECT v FROM meta WHERE k = 'next_no'", [], |r| r.get::<_, i64>(0)).optional().map_err(|e| sql_kind(&e))?.unwrap_or(1).max(1);
        let made: Vec<Sticky> = folds.iter().enumerate().map(|(i, f)| Sticky { fold_no: first + i as i64, stub: stub(first + i as i64, f) }).collect();
        let est: u64 =
            folds.iter().zip(&made).map(|(f, m)| (f.original.len() + m.stub.len() + f.call_id.len() + conv.len() + session.len()) as u64 + ROW_OVERHEAD).sum();
        if est > self.cap_bytes {
            return Err(TOO_LARGE.into()); // the transaction rolls back on drop: nothing written
        }
        // near the cap, and plainly no room even with every fold that may go gone (the rest are held): refused before
        // anything is written, so a store full of held folds isn't written and vacuumed again for each refused batch
        if size + est > self.cap_bytes {
            let may_go: i64 = tx
                .query_row("SELECT COALESCE(SUM(bytes + length(stub) + ?2), 0) FROM folds WHERE used <= ?1", params![cutoff, ROW_OVERHEAD as i64], |r| r.get(0))
                .map_err(|e| sql_kind(&e))?;
            if size.saturating_sub(may_go.max(0) as u64) + est > self.cap_bytes {
                return Err(TOO_LARGE.into());
            }
        }
        {
            let mut ins = tx
                .prepare_cached(
                    "INSERT INTO folds (session, fold_no, conv, call_id, hash, turn, stub, original, bytes, created, used) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?10)",
                )
                .map_err(|e| sql_kind(&e))?;
            let now = now_ms();
            for (f, m) in folds.iter().zip(&made) {
                ins.execute(params![session, m.fold_no, conv, f.call_id, &f.hash[..], f.turn as i64, m.stub, f.original, f.original.len() as i64, now])
                    .map_err(|e| sql_kind(&e))?;
            }
            tx.execute(
                "INSERT INTO meta (k, v) VALUES ('next_no', ?1) ON CONFLICT(k) DO UPDATE SET v = MAX(v, excluded.v)",
                params![first + folds.len() as i64],
            )
            .map_err(|e| sql_kind(&e))?;
        }
        tx.commit().map_err(|e| sql_kind(&e))?;
        let enforced = self.enforce(first, cutoff);
        #[cfg(test)]
        let enforced = match FAIL_ENFORCE.with(|f| f.get()) {
            Some(false) => Ok(false),
            Some(true) => Err("sqlite injected".to_string()),
            None => enforced,
        };
        if enforced == Ok(true) {
            return Ok(made);
        }
        // it doesn't fit even with every older fold that may go gone, or the enforcement failed: the batch failed.
        // Take it back out (its numbers are never given again) and check the file is under the cap again.
        if self.take_back(session, first, folds.len() as i64, cutoff) != Ok(true) {
            self.broken = true;
            return Err(OVER_CAP.into());
        }
        Err(TOO_LARGE.into())
    }

    /// A failed batch's cleanup: delete it, give the space back, and measure the file. Ok(true): under the cap again.
    fn take_back(&mut self, session: &str, first: i64, n: i64, cutoff: i64) -> Result<bool, String> {
        #[cfg(test)]
        if FAIL_CLEANUP.with(|f| f.get()) {
            return Err("sqlite injected".into());
        }
        self.conn
            .execute("DELETE FROM folds WHERE session = ?1 AND fold_no >= ?2 AND fold_no < ?3", params![session, first, first + n])
            .map_err(|e| sql_kind(&e))?;
        self.compact(true)?;
        if self.under_caps()? {
            return Ok(true);
        }
        // still over (it was under before the batch, so this is unexpected): prune what may go, and measure again
        self.enforce(i64::MAX, cutoff)
    }

    fn pragma(&self, name: &str) -> Result<u64, String> {
        self.conn.query_row(&format!("PRAGMA {name}"), [], |r| r.get::<_, i64>(0)).map(|n| n.max(0) as u64).map_err(|e| sql_kind(&e))
    }

    /// The bytes the data takes now, free pages left out.
    fn used_bytes(&self) -> Result<u64, String> {
        Ok(self.pragma("page_count")?.saturating_sub(self.pragma("freelist_count")?) * self.pragma("page_size")?)
    }

    fn under_caps(&self) -> Result<bool, String> {
        Ok(self.file_bytes()? <= self.cap_bytes && self.rows()? <= self.max_rows)
    }

    /// Delete the `n` oldest folds numbered below `before` and held before `cutoff`, noting per session the highest
    /// number pruned (so a recall of it says pruned). Returns how many went.
    fn delete_oldest(&mut self, before: i64, cutoff: i64, n: u64) -> Result<u64, String> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e| sql_kind(&e))?;
        let pick = "SELECT rowid FROM folds WHERE fold_no < ?1 AND used <= ?3 ORDER BY fold_no, rowid LIMIT ?2";
        tx.execute(
            &format!(
                "INSERT INTO pruned (session, upto) SELECT session, MAX(fold_no) FROM folds WHERE rowid IN ({pick}) GROUP BY session
                 ON CONFLICT(session) DO UPDATE SET upto = MAX(upto, excluded.upto)"
            ),
            params![before, n as i64, cutoff],
        )
        .map_err(|e| sql_kind(&e))?;
        let gone = tx.execute(&format!("DELETE FROM folds WHERE rowid IN ({pick})"), params![before, n as i64, cutoff]).map_err(|e| sql_kind(&e))? as u64;
        tx.commit().map_err(|e| sql_kind(&e))?;
        Ok(gone)
    }

    /// Over a cap (the bytes on the disk, or the rows): delete the oldest folds numbered below `keep_from` (and held
    /// before `cutoff`: a fold held since is never pruned) until under
    /// 90% of both, give the space back to the disk, then measure the file again and go on until it is under the cap
    /// itself. Ok(false): it can't be, even with every such fold (and the pruned-numbers rows of channels with no
    /// folds left) gone. A pruned fold's stub may stay in a conversation bcl holds in memory; elision checks every stub
    /// it sends against the store, and a recall of one says it was pruned.
    fn enforce(&mut self, keep_from: i64, cutoff: i64) -> Result<bool, String> {
        if self.under_caps()? {
            return Ok(true);
        }
        let (byte_target, row_target) = (self.cap_bytes / 10 * 9, self.max_rows / 10 * 9);
        loop {
            let over_rows = self.rows()?.saturating_sub(row_target);
            if over_rows == 0 && self.used_bytes()? <= byte_target {
                break;
            }
            if self.delete_oldest(keep_from, cutoff, over_rows.clamp(16, 4096))? == 0 {
                break; // nothing older left
            }
        }
        self.compact(false)?;
        // the hard guarantee: the file as it is on the disk now
        let mut n = 16;
        while !self.under_caps()? {
            if self.delete_oldest(keep_from, cutoff, n)? == 0 {
                self.conn.execute("DELETE FROM pruned WHERE session NOT IN (SELECT session FROM folds)", []).map_err(|e| sql_kind(&e))?;
                self.compact(true)?;
                return self.under_caps();
            }
            self.compact(true)?;
            n = (n * 2).min(4096);
        }
        Ok(true)
    }

    /// Give free pages back to the disk and truncate the WAL; `full` (or a file still over, or much free space left,
    /// as in one made before auto_vacuum was set) runs a full VACUUM.
    fn compact(&self, full: bool) -> Result<(), String> {
        self.conn.execute_batch("PRAGMA incremental_vacuum;").map_err(|e| sql_kind(&e))?;
        self.checkpoint()?;
        if full || self.file_bytes()? > self.cap_bytes || self.pragma("freelist_count")? * self.pragma("page_size")? > self.cap_bytes / 4 {
            self.conn.execute_batch("VACUUM;").map_err(|e| sql_kind(&e))?;
            self.checkpoint()?;
        }
        Ok(())
    }

    fn checkpoint(&self) -> Result<(), String> {
        self.conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(())).map_err(|e| sql_kind(&e))
    }

    /// What a session's fold holds, by its call id (phase 3 keeps folded turns and images under reserved prefixes).
    pub fn call_id_of(&self, session: &str, fold_no: i64) -> Result<Option<String>, String> {
        self.conn
            .query_row("SELECT call_id FROM folds WHERE session = ?1 AND fold_no = ?2", params![session, fold_no], |r| r.get::<_, String>(0))
            .optional()
            .map_err(|e| sql_kind(&e))
    }

    /// A session's fold, by number: only that session's. An empty session reads nothing.
    pub fn recall(&self, session: &str, fold_no: i64) -> Result<Found, String> {
        if session.is_empty() {
            return Ok(Found::Missing);
        }
        let row = self
            .conn
            .query_row("SELECT turn, original FROM folds WHERE session = ?1 AND fold_no = ?2", params![session, fold_no], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?))
            })
            .optional()
            .map_err(|e| sql_kind(&e))?;
        Ok(match row {
            Some((turn, Some(text))) => Found::Original { turn, text },
            Some((_, None)) => Found::Pruned, // a store from round 1 kept pruned rows without their originals
            None => {
                let upto = self
                    .conn
                    .query_row("SELECT upto FROM pruned WHERE session = ?1", params![session], |r| r.get::<_, i64>(0))
                    .optional()
                    .map_err(|e| sql_kind(&e))?;
                if upto.is_some_and(|u| fold_no <= u) {
                    Found::Pruned
                } else {
                    Found::Missing
                }
            }
        })
    }
}

/// Bring an older store's schema up to date, in ONE transaction (all of it or none: an interruption anywhere leaves the
/// store as it was, and the next open does it again).
///
/// From a round-1/2 store without `used`: the column is added, each fold held as of its creation. From a store with
/// per-session counters (round 2): the store-wide counter (the high-water mark) is set above every number any session
/// was given *before* anything is dropped, each session's counter becomes the highest number it may have had pruned,
/// and only then does the old table go. So a fold number is never given twice, whatever step is interrupted.
fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    let tx = rusqlite::Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    let has_used = tx.query_row("SELECT COUNT(*) FROM pragma_table_info('folds') WHERE name = 'used'", [], |r| r.get::<_, i64>(0))? > 0;
    if !has_used {
        tx.execute_batch("ALTER TABLE folds ADD COLUMN used INTEGER NOT NULL DEFAULT 0; UPDATE folds SET used = created;")?;
    }
    step("used")?;
    let has_counters = tx.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='counters'", [], |r| r.get::<_, i64>(0))? > 0;
    let mut top: i64 = tx.query_row("SELECT COALESCE(MAX(fold_no), 0) + 1 FROM folds", [], |r| r.get(0))?;
    if has_counters {
        top = top.max(tx.query_row("SELECT COALESCE(MAX(next_no), 1) FROM counters", [], |r| r.get(0))?);
    }
    // the high-water mark first
    tx.execute("INSERT INTO meta (k, v) VALUES ('next_no', ?1) ON CONFLICT(k) DO UPDATE SET v = MAX(v, excluded.v)", params![top])?;
    step("high_water")?;
    if has_counters {
        tx.execute(
            "INSERT INTO pruned (session, upto) SELECT session, next_no - 1 FROM counters WHERE next_no > 1
               ON CONFLICT(session) DO UPDATE SET upto = MAX(upto, excluded.upto)",
            [],
        )?;
        step("pruned")?;
        tx.execute("DROP TABLE counters", [])?;
        step("dropped")?;
    }
    tx.commit()
}

/// A test's simulated failure at a migration step: the transaction is dropped there, uncommitted, as if the process died.
#[cfg(test)]
fn step(name: &'static str) -> rusqlite::Result<()> {
    if FAIL_AT.with(|f| f.get()) == Some(name) {
        return Err(rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_IOERR), None));
    }
    Ok(())
}

#[cfg(not(test))]
fn step(_: &'static str) -> rusqlite::Result<()> {
    Ok(())
}

#[cfg(test)]
thread_local! {
    static FAIL_AT: std::cell::Cell<Option<&'static str>> = const { std::cell::Cell::new(None) };
    /// Some(false): the cap enforcement after a commit says it can't fit; Some(true): it errors
    static FAIL_ENFORCE: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
    static FAIL_CLEANUP: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static CLOCK: std::cell::Cell<Option<i64>> = const { std::cell::Cell::new(None) };
}

/// Owner read and write only.
fn restrict(p: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if p.exists() {
            let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o600));
        }
    }
    #[cfg(not(unix))]
    let _ = p;
}

/// An SQLite error as the log may show it: its code, never a message (which could quote a value).
fn sql_kind(e: &rusqlite::Error) -> String {
    match e {
        rusqlite::Error::SqliteFailure(f, _) => format!("sqlite {:?}", f.code),
        _ => "sqlite error".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("bcl-store-{name}-{}-{}", std::process::id(), now_ms()));
        std::fs::create_dir_all(&d).unwrap();
        d.join("folds.db")
    }

    fn fold<'a>(id: &'a str, original: &'a str, turn: usize) -> NewFold<'a> {
        NewFold { call_id: id, hash: [turn as u8; 32], turn, original }
    }

    fn stub_of(_: i64, f: &NewFold) -> String {
        format!("stub {}", f.call_id)
    }

    fn hashed(i: i64) -> [u8; 32] {
        let mut h = [0u8; 32];
        h[..8].copy_from_slice(&i.to_le_bytes());
        h
    }

    #[test]
    fn save_recall_and_stickies() {
        let p = tmp("save");
        let mut s = Store::open(&p, DEFAULT_CAP_BYTES).unwrap();
        assert_eq!(s.next_no().unwrap(), 1);
        let made = s.save("general", "general/abc", &[fold("toolu_1", "one", 3), fold("toolu_2", "two", 5)], stub_of).unwrap();
        assert_eq!(made.iter().map(|m| m.fold_no).collect::<Vec<_>>(), vec![1, 2]);
        assert_eq!(s.next_no().unwrap(), 3);
        assert_eq!(s.recall("general", 2).unwrap(), Found::Original { turn: 5, text: "two".into() });
        assert!(s.has_all("general", &[1, 2]).unwrap());
        assert!(!s.has_all("general", &[1, 3]).unwrap());
        assert!(!s.has_all("car", &[1]).unwrap());
        let st = s.stickies("general/abc").unwrap();
        assert_eq!(st[&("toolu_1".to_string(), [3; 32])], Sticky { fold_no: 1, stub: "stub toolu_1".into() });
        drop(s);
        // across a restart
        let s = Store::open(&p, DEFAULT_CAP_BYTES).unwrap();
        assert_eq!(s.stickies("general/abc").unwrap().len(), 2);
        assert_eq!(s.next_no().unwrap(), 3);
        assert_eq!(s.pragma("auto_vacuum").unwrap(), 2, "incremental, set at creation");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn a_session_reads_only_its_own_folds() {
        let mut s = Store::open(&tmp("scope"), DEFAULT_CAP_BYTES).unwrap();
        s.save("general", "general/abc", &[fold("a", "general's secret output", 1)], stub_of).unwrap();
        s.save("car", "car/def", &[fold("a", "car's output", 1)], stub_of).unwrap();
        // numbers are store-wide: general's F1, car's F2
        assert_eq!(s.recall("car", 2).unwrap(), Found::Original { turn: 1, text: "car's output".into() });
        assert_eq!(s.recall("general", 1).unwrap(), Found::Original { turn: 1, text: "general's secret output".into() });
        assert_eq!(s.recall("car", 1).unwrap(), Found::Missing, "another session's number");
        assert_eq!(s.recall("other", 1).unwrap(), Found::Missing);
        assert_eq!(s.recall("", 1).unwrap(), Found::Missing);
        assert_eq!(s.recall("car", 3).unwrap(), Found::Missing);
    }

    #[test]
    fn a_changed_result_gets_its_own_row_and_the_old_one_stays() {
        let mut s = Store::open(&tmp("versions"), DEFAULT_CAP_BYTES).unwrap();
        s.save("g", "g/k", &[fold("a", "old", 1)], stub_of).unwrap();
        s.save("g", "g/k", &[NewFold { call_id: "a", hash: [9; 32], turn: 1, original: "newer" }], |_, _| "new stub".into()).unwrap();
        let st = s.stickies("g/k").unwrap();
        assert_eq!(st.len(), 2);
        assert_eq!(st[&("a".to_string(), [1; 32])].stub, "stub a", "the first version's stub is unchanged");
        assert_eq!(st[&("a".to_string(), [9; 32])].stub, "new stub");
        assert_eq!(s.recall("g", 1).unwrap(), Found::Original { turn: 1, text: "old".into() }, "F1 still reads the old version");
        assert_eq!(s.recall("g", 2).unwrap(), Found::Original { turn: 1, text: "newer".into() });
        // the same version twice is refused, never numbered again
        assert!(s.save("g", "g/k", &[fold("a", "old", 1)], stub_of).is_err());
        assert_eq!(s.next_no().unwrap(), 3);
    }

    #[test]
    fn the_file_stays_under_the_cap() {
        let p = tmp("cap");
        let cap = 512 * 1024;
        let mut s = Store::open(&p, cap).unwrap();
        s.set_grace_ms(0);
        let big: String = (0..4000).map(|i| char::from(b'a' + (i % 26) as u8)).collect();
        let mut max = 0;
        for i in 0..2000i64 {
            let id = format!("c{i}");
            // sessions come and go, so pruned-number rows pile up too
            let sess = format!("s{}", i / 50);
            s.save(&sess, &format!("{sess}/k"), &[NewFold { call_id: &id, hash: hashed(i), turn: i as usize, original: &big }], stub_of).unwrap();
            max = max.max(s.disk_bytes());
            assert!(s.disk_bytes() <= cap, "after insert {i}: {} bytes on disk", s.disk_bytes());
            assert!(s.file_bytes().unwrap() <= cap);
        }
        assert!(max > cap / 2, "it did fill up: {max}");
        // the oldest are gone, the newest kept, and the numbering goes on
        assert_eq!(s.recall("s0", 1).unwrap(), Found::Pruned);
        assert!(matches!(s.recall("s39", 2000).unwrap(), Found::Original { .. }));
        assert_eq!(s.next_no().unwrap(), 2001);
        drop(s);
        let len = std::fs::metadata(&p).unwrap().len() + std::fs::metadata(with_ext(&p, "-wal")).map(|m| m.len()).unwrap_or(0);
        assert!(len <= cap, "{len}");
    }

    /// The finding: many inserts, then a fold larger than the cap. The file never goes over, the oversize fold is
    /// refused (nothing of it stays, its number isn't given again), and no fold older than it was pruned for its sake.
    #[test]
    fn an_oversize_fold_is_refused_and_the_file_stays_under_the_cap() {
        let p = tmp("oversize");
        let cap = 256 * 1024;
        let mut s = Store::open(&p, cap).unwrap();
        s.set_grace_ms(0);
        let mid = "m".repeat(3000);
        for i in 0..300i64 {
            let id = format!("c{i}");
            s.save("g", "g/k", &[NewFold { call_id: &id, hash: hashed(i), turn: 0, original: &mid }], stub_of).unwrap();
            assert!(s.file_bytes().unwrap() <= cap);
        }
        let rows_before = s.rows().unwrap();
        let next = s.next_no().unwrap();
        // plainly too large: refused before anything is written
        let huge = "h".repeat(cap as usize + 1);
        let r = s.save("g", "g/k", &[NewFold { call_id: "huge", hash: [7; 32], turn: 0, original: &huge }], stub_of);
        assert_eq!(r, Err(TOO_LARGE.to_string()));
        assert_eq!(s.rows().unwrap(), rows_before, "nothing older pruned for it");
        assert!(s.stickies("g/k").unwrap().keys().all(|k| k.0 != "huge"));
        // just under the cap as text, but over it once stored: refused (before it is written, since even with every
        // older fold gone there is plainly no room; else written, pruned around, still over, and taken out)
        let nearly = "n".repeat(cap as usize - 4096);
        let r = s.save("g", "g/k", &[NewFold { call_id: "nearly", hash: [8; 32], turn: 0, original: &nearly }], stub_of);
        assert_eq!(r, Err(TOO_LARGE.to_string()));
        assert!(s.stickies("g/k").unwrap().keys().all(|k| k.0 != "nearly"));
        assert!(s.file_bytes().unwrap() <= cap && s.disk_bytes() <= cap, "{}", s.file_bytes().unwrap());
        assert!(s.next_no().unwrap() >= next, "a number taken is never given again");
        // and the store goes on working
        s.save("g", "g/k", &[NewFold { call_id: "after", hash: [9; 32], turn: 0, original: &mid }], stub_of).unwrap();
        assert!(s.file_bytes().unwrap() <= cap);
    }

    /// A save prunes only what is older than its batch, even when the batch alone is most of the cap.
    #[test]
    fn a_save_never_prunes_its_own_batch() {
        let cap = 256 * 1024;
        let mut s = Store::open(&tmp("ownbatch"), cap).unwrap();
        s.set_grace_ms(0);
        let mid = "m".repeat(3000);
        for i in 0..40i64 {
            let id = format!("old{i}");
            s.save("g", "g/k", &[NewFold { call_id: &id, hash: hashed(i), turn: 0, original: &mid }], stub_of).unwrap();
        }
        let ids: Vec<String> = (0..45).map(|i| format!("new{i}")).collect();
        let batch: Vec<NewFold> =
            ids.iter().enumerate().map(|(i, id)| NewFold { call_id: id, hash: hashed(1000 + i as i64), turn: 1, original: &mid }).collect();
        let made = s.save("g", "g/k", &batch, stub_of).unwrap();
        let nos: Vec<i64> = made.iter().map(|m| m.fold_no).collect();
        assert!(s.has_all("g", &nos).unwrap(), "every fold of the batch is there");
        assert!(s.file_bytes().unwrap() <= cap);
        assert_eq!(s.recall("g", 1).unwrap(), Found::Pruned, "older ones went instead");
    }

    #[test]
    fn the_row_count_is_capped() {
        let mut s = Store::open_with(&tmp("rows"), DEFAULT_CAP_BYTES, 100).unwrap();
        s.set_grace_ms(0);
        for i in 0..250i64 {
            let id = format!("c{i}");
            s.save("g", "g/k", &[NewFold { call_id: &id, hash: hashed(i), turn: 0, original: "x" }], stub_of).unwrap();
            assert!(s.rows().unwrap() <= 100);
        }
        assert!(matches!(s.recall("g", 250).unwrap(), Found::Original { .. }));
        assert_eq!(s.recall("g", 1).unwrap(), Found::Pruned);
        // more folds in one batch than the cap allows: refused
        let ids: Vec<String> = (0..101).map(|i| format!("b{i}")).collect();
        let batch: Vec<NewFold> =
            ids.iter().enumerate().map(|(i, id)| NewFold { call_id: id, hash: hashed(5000 + i as i64), turn: 0, original: "x" }).collect();
        assert_eq!(s.save("g", "g/k", &batch, stub_of), Err(TOO_LARGE.to_string()));
    }

    #[test]
    fn a_store_made_without_auto_vacuum_is_brought_under_the_cap() {
        let p = tmp("old");
        {
            let c = Connection::open(&p).unwrap();
            c.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE folds (session TEXT NOT NULL, fold_no INTEGER NOT NULL, conv TEXT NOT NULL, call_id TEXT NOT NULL, hash BLOB NOT NULL, turn INTEGER NOT NULL, stub TEXT NOT NULL, original TEXT, bytes INTEGER NOT NULL, created INTEGER NOT NULL, PRIMARY KEY (session, fold_no)); CREATE UNIQUE INDEX folds_by_call ON folds(conv, call_id);").unwrap();
            let big = "y".repeat(8000);
            for i in 0..200 {
                c.execute("INSERT INTO folds VALUES ('g', ?1, 'g/k', ?2, x'00', 0, 's', ?3, 8000, ?1)", params![i + 1, format!("c{i}"), big]).unwrap();
            }
        }
        let cap = 600 * 1024;
        let s = Store::open(&p, cap).unwrap();
        assert!(s.disk_bytes() <= cap, "{}", s.disk_bytes());
        assert_eq!(s.next_no().unwrap(), 201, "the counter starts after the old store's numbers");
    }

    /// A round-2 store (per-session counters): numbers already given in any session are never given again, and a
    /// session's pruned numbers still read as pruned.
    #[test]
    fn a_store_with_per_session_counters_moves_to_one_counter() {
        let p = tmp("counters");
        {
            let c = Connection::open(&p).unwrap();
            c.execute_batch("CREATE TABLE folds (session TEXT NOT NULL, fold_no INTEGER NOT NULL, conv TEXT NOT NULL, call_id TEXT NOT NULL, hash BLOB NOT NULL, turn INTEGER NOT NULL, stub TEXT NOT NULL, original TEXT, bytes INTEGER NOT NULL, created INTEGER NOT NULL, PRIMARY KEY (session, fold_no));
                 CREATE TABLE counters (session TEXT PRIMARY KEY, next_no INTEGER NOT NULL);
                 INSERT INTO folds VALUES ('a', 3, 'a/k', 'x', x'00', 0, 's', 'three', 5, 1);
                 INSERT INTO counters VALUES ('a', 4), ('b', 9);").unwrap();
        }
        let mut s = Store::open(&p, DEFAULT_CAP_BYTES).unwrap();
        assert_eq!(s.next_no().unwrap(), 9);
        assert_eq!(s.recall("b", 8).unwrap(), Found::Pruned);
        assert_eq!(s.recall("a", 2).unwrap(), Found::Pruned);
        assert!(matches!(s.recall("a", 3).unwrap(), Found::Original { .. }));
        let made = s.save("b", "b/k", &[fold("y", "new", 1)], stub_of).unwrap();
        assert_eq!(made[0].fold_no, 9);
    }

    fn mid_fold(s: &mut Store, sess: &str, i: i64, text: &str) -> Result<Vec<Sticky>, String> {
        let id = format!("c{i}");
        s.save(sess, &format!("{sess}/k"), &[NewFold { call_id: &id, hash: hashed(i), turn: 0, original: text }], stub_of)
    }

    fn at(t: Option<i64>) {
        CLOCK.with(|c| c.set(t));
    }

    /// Finding 3: only folds held before the grace window go. Inside it, the new batch is refused instead; once the
    /// window has passed, the same batch prunes them. A fold a request holds (checked again) gets the window anew.
    #[test]
    fn folds_inside_the_grace_window_are_never_pruned() {
        let cap = 256 * 1024;
        let mut s = Store::open(&tmp("grace"), cap).unwrap();
        let t0 = 1_000_000_000_000;
        at(Some(t0));
        let mid = "m".repeat(3000);
        let mut i = 0;
        // fill to near the cap, all made "now"
        loop {
            match mid_fold(&mut s, "a", i, &mid) {
                Ok(_) => i += 1,
                Err(e) => {
                    assert_eq!(e, TOO_LARGE);
                    break;
                }
            }
            assert!(i < 200, "never refused");
        }
        let kept = s.rows().unwrap();
        assert_eq!(kept as i64, i, "nothing pruned inside the window: the new batch was refused instead");
        assert!(s.has_all("a", &(1..=i).collect::<Vec<_>>()).unwrap());
        assert!(s.file_bytes().unwrap() <= cap && !s.broken());
        // F1 is held by a request 14 minutes on; the rest aren't
        at(Some(t0 + 14 * 60_000));
        assert!(s.hold("a", &[1]).unwrap());
        assert!(!s.hold("a", &[1, 9999]).unwrap(), "a missing fold: not all there");
        // 16 minutes on: the others are past the window and may go, F1 (held 2 minutes ago) may not
        at(Some(t0 + 16 * 60_000));
        mid_fold(&mut s, "b", 1000, &mid).unwrap();
        assert!(matches!(s.recall("a", 1).unwrap(), Found::Original { .. }), "held: kept");
        assert_eq!(s.recall("a", 2).unwrap(), Found::Pruned, "past the window: pruned");
        assert!(s.file_bytes().unwrap() <= cap);
        at(None);
    }

    /// Finding 1: the cap enforcement after a commit says it can't fit, or errors: the batch is taken back out and the
    /// save fails, the store still under its cap and usable.
    #[test]
    fn a_failed_enforcement_after_commit_fails_the_batch() {
        let cap = 256 * 1024;
        let mut s = Store::open(&tmp("enforce-fail"), cap).unwrap();
        mid_fold(&mut s, "g", 0, "first").unwrap();
        for how in [false, true] {
            FAIL_ENFORCE.with(|f| f.set(Some(how)));
            let next = s.next_no().unwrap();
            let r = mid_fold(&mut s, "g", 1, "second");
            FAIL_ENFORCE.with(|f| f.set(None));
            assert_eq!(r, Err(TOO_LARGE.to_string()), "errored: {how}");
            assert_eq!(s.rows().unwrap(), 1, "the batch is gone again");
            assert_eq!(s.recall("g", next).unwrap(), Found::Missing);
            assert!(s.next_no().unwrap() > next, "its number isn't given again");
            assert!(!s.broken() && s.file_bytes().unwrap() <= cap);
        }
        mid_fold(&mut s, "g", 1, "second").unwrap();
    }

    /// Finding 1: when the cleanup of a failed batch fails too, the store is broken: every later save is refused.
    #[test]
    fn a_failed_cleanup_breaks_the_store() {
        let mut s = Store::open(&tmp("cleanup-fail"), 256 * 1024).unwrap();
        FAIL_ENFORCE.with(|f| f.set(Some(true)));
        FAIL_CLEANUP.with(|f| f.set(true));
        let r = mid_fold(&mut s, "g", 0, "x");
        FAIL_ENFORCE.with(|f| f.set(None));
        FAIL_CLEANUP.with(|f| f.set(false));
        assert_eq!(r, Err(OVER_CAP.to_string()));
        assert!(s.broken());
        assert_eq!(mid_fold(&mut s, "g", 1, "y"), Err(OVER_CAP.to_string()), "a broken store saves nothing");
    }

    /// Finding 1: a store that can't be brought under its cap at open (here its bare schema is over a tiny cap) isn't
    /// opened at all: the caller does without it.
    #[test]
    fn a_store_that_cant_get_under_its_cap_at_open_isnt_used() {
        let p = tmp("open-over");
        drop(Store::open(&p, DEFAULT_CAP_BYTES).unwrap());
        assert_eq!(Store::open(&p, 1024).err(), Some(OVER_CAP.to_string()));
        // one that is just over is pruned at open, but only of folds outside the grace window: with every fold
        // recent (possibly held by another process), it isn't opened; once they age past the window, it is
        let p = tmp("open-prune");
        {
            let mut s = Store::open(&p, DEFAULT_CAP_BYTES).unwrap();
            let big = "b".repeat(8000);
            for i in 0..100 {
                mid_fold(&mut s, "g", i, &big).unwrap();
            }
        }
        let cap = 300 * 1024;
        assert_eq!(Store::open(&p, cap).err(), Some(OVER_CAP.to_string()), "recent folds are never pruned at open");
        {
            let c = Connection::open(&p).unwrap();
            c.execute("UPDATE folds SET created = 1, used = 1", []).unwrap(); // all long past the window
        }
        let s = Store::open(&p, cap).unwrap();
        assert!(s.disk_bytes() <= cap && s.rows().unwrap() < 100);
    }

    /// Finding 2: the move from per-session counters, interrupted at every step (the transaction dropped there,
    /// uncommitted, as if the process died): the next open finishes it, and no number is ever given twice.
    #[test]
    fn an_interrupted_counters_migration_never_reuses_a_number() {
        for fail in ["used", "high_water", "pruned", "dropped"] {
            let p = tmp(&format!("mig-{fail}"));
            {
                let c = Connection::open(&p).unwrap();
                c.execute_batch("CREATE TABLE folds (session TEXT NOT NULL, fold_no INTEGER NOT NULL, conv TEXT NOT NULL, call_id TEXT NOT NULL, hash BLOB NOT NULL, turn INTEGER NOT NULL, stub TEXT NOT NULL, original TEXT, bytes INTEGER NOT NULL, created INTEGER NOT NULL, PRIMARY KEY (session, fold_no));
                     CREATE TABLE counters (session TEXT PRIMARY KEY, next_no INTEGER NOT NULL);
                     INSERT INTO folds VALUES ('a', 3, 'a/k', 'x', x'00', 0, 's', 'three', 5, 1);
                     INSERT INTO counters VALUES ('a', 4), ('b', 9);").unwrap();
            }
            FAIL_AT.with(|f| f.set(Some(fail)));
            let r = Store::open(&p, DEFAULT_CAP_BYTES);
            FAIL_AT.with(|f| f.set(None));
            assert!(r.is_err(), "{fail}: the open failed there");
            drop(r);
            {
                // nothing of it was kept: the old table is still there, so the next open can do it all again
                let c = Connection::open(&p).unwrap();
                let n: i64 = c.query_row("SELECT COUNT(*) FROM counters", [], |r| r.get(0)).unwrap();
                assert_eq!(n, 2, "{fail}");
            }
            let mut s = Store::open(&p, DEFAULT_CAP_BYTES).unwrap();
            assert_eq!(s.next_no().unwrap(), 9, "{fail}");
            assert_eq!(s.recall("b", 8).unwrap(), Found::Pruned, "{fail}");
            assert_eq!(s.recall("a", 2).unwrap(), Found::Pruned, "{fail}");
            assert_eq!(s.save("b", "b/k", &[fold("y", "new", 1)], stub_of).unwrap()[0].fold_no, 9, "{fail}");
            drop(s);
            let s = Store::open(&p, DEFAULT_CAP_BYTES).unwrap();
            assert_eq!(s.next_no().unwrap(), 10, "{fail}: and after the move, across a restart");
            let gone: i64 = s.conn.query_row("SELECT COUNT(*) FROM sqlite_master WHERE name = 'counters'", [], |r| r.get(0)).unwrap();
            assert_eq!(gone, 0);
        }
    }
}

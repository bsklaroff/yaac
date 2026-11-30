//! Spike 37: the relay keeps what each container prints. The shim writes the
//! container's output into a FIFO; the relay reads it and writes the log
//! files itself, dropping what it cannot write (ENOSPC, EDQUOT, EFBIG), and
//! caps them by its own writing: one file until it holds half the cap, then
//! another, removing the one before (`<dir>/<name>.<seq>.log`).
//!
//! One epoll set holds every FIFO. LOGTHREAD=1 (the default) runs it on a
//! thread of its own; LOGTHREAD=0 drives it from the relay's own loop, so a
//! slow write there holds up the connections too (for comparison).
//! PIPE_SZ sets each FIFO's buffer (F_SETPIPE_SZ). RATE (bytes a second, per
//! FIFO) bounds what a printer may have written; past it the relay reads and
//! drops. FDSTORE=1 hands each FIFO's descriptor to systemd's store, so a
//! restarted relay gets the same read end back (LISTEN_FDNAMES "log@<fifo>";
//! an fd name may not hold a colon).
use std::collections::HashMap;
use std::io::Write;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex, OnceLock};

pub static DROPPED: AtomicU64 = AtomicU64::new(0);
pub static WRITTEN: AtomicU64 = AtomicU64::new(0);
pub static READS: AtomicU64 = AtomicU64::new(0);

struct Log {
    fd: OwnedFd,
    fifo: String,
    dir: String,
    name: String,
    cap: u64,
    seq: u64,
    file: std::fs::File,
    size: u64,
    rate: u64,
    tokens: f64,
    refilled: std::time::Instant,
}

struct Copier {
    ep: OwnedFd,
    logs: Mutex<HashMap<RawFd, Log>>,
    /// RATE_MODE=block: FIFOs taken out of the epoll set until their budget
    /// refills, so the printer blocks in the kernel and costs the relay nothing.
    paused: Mutex<Vec<(std::time::Instant, RawFd)>>,
}

static COPIER: OnceLock<Arc<Copier>> = OnceLock::new();
/// FIFO descriptors systemd handed back at start, by FIFO path.
static INHERITED: OnceLock<Mutex<HashMap<String, OwnedFd>>> = OnceLock::new();

fn env_u64(k: &str) -> Option<u64> { std::env::var(k).ok().and_then(|v| v.parse().ok()) }

fn open_file(dir: &str, name: &str, seq: u64) -> std::io::Result<std::fs::File> {
    std::fs::OpenOptions::new().create(true).append(true).open(format!("{dir}/{name}.{seq}.log"))
}

/// The newest file of a container's log and its size, or a fresh first one.
fn newest(dir: &str, name: &str) -> (u64, u64) {
    let mut best = None;
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let f = e.file_name().to_string_lossy().to_string();
        if let Some(rest) = f.strip_prefix(&format!("{name}.")) {
            if let Some(n) = rest.strip_suffix(".log").and_then(|s| s.parse::<u64>().ok()) {
                if best.map(|(b, _)| n > b).unwrap_or(true) { best = Some((n, e.metadata().map(|m| m.len()).unwrap_or(0))); }
            }
        }
    }
    best.unwrap_or((1, 0))
}

fn copier() -> Arc<Copier> {
    COPIER.get_or_init(|| {
        let ep = unsafe { libc::epoll_create1(libc::EPOLL_CLOEXEC) };
        let c = Arc::new(Copier { ep: unsafe { OwnedFd::from_raw_fd(ep) }, logs: Mutex::new(HashMap::new()), paused: Mutex::new(Vec::new()) });
        if std::env::var("LOGTHREAD").map(|v| v != "0").unwrap_or(true) {
            let c2 = c.clone();
            std::thread::Builder::new().name("relay-logs".into()).spawn(move || loop { c2.step(-1); }).unwrap();
            eprintln!("relay: logs copied on a thread of their own");
        } else {
            let c2 = c.clone();
            tokio::task::spawn_local(async move {
                let afd = tokio::io::unix::AsyncFd::with_interest(c2.ep.as_raw_fd(), tokio::io::Interest::READABLE).unwrap();
                loop {
                    let Ok(mut g) = afd.readable().await else { return };
                    c2.step(0);
                    g.clear_ready();
                }
            });
            eprintln!("relay: logs copied on the relay's own thread");
        }
        if std::env::var("LOGSTAT").is_ok() {
            std::thread::spawn(|| loop {
                std::thread::sleep(std::time::Duration::from_secs(5));
                eprintln!("relay: logs written {} dropped {} reads {}", WRITTEN.load(Relaxed), DROPPED.load(Relaxed), READS.load(Relaxed));
            });
        }
        c
    }).clone()
}

impl Copier {
    /// Wait (timeout ms; -1 forever, 0 not at all) and copy what is readable.
    fn step(&self, timeout: i32) {
        let now = std::time::Instant::now();
        let mut timeout = timeout;
        {
            let mut p = self.paused.lock().unwrap();
            p.retain(|(at, fd)| if *at <= now {
                let mut ev = libc::epoll_event { events: libc::EPOLLIN as u32, u64: *fd as u64 };
                unsafe { libc::epoll_ctl(self.ep.as_raw_fd(), libc::EPOLL_CTL_ADD, *fd, &mut ev) };
                false
            } else { true });
            if let Some(next) = p.iter().map(|(at, _)| *at).min() {
                let ms = next.saturating_duration_since(now).as_millis() as i32 + 1;
                if timeout < 0 || ms < timeout { timeout = ms; }
            }
        }
        let mut evs = [libc::epoll_event { events: 0, u64: 0 }; 64];
        let n = unsafe { libc::epoll_wait(self.ep.as_raw_fd(), evs.as_mut_ptr(), 64, timeout) };
        if n <= 0 { return; }
        let mut logs = self.logs.lock().unwrap();
        for e in &evs[..n as usize] {
            let fd = e.u64 as RawFd;
            if let Some(l) = logs.get_mut(&fd) {
                if let Some(wait) = l.drain() {
                    unsafe { libc::epoll_ctl(self.ep.as_raw_fd(), libc::EPOLL_CTL_DEL, fd, std::ptr::null_mut()) };
                    self.paused.lock().unwrap().push((std::time::Instant::now() + wait, fd));
                }
            }
        }
    }
}

impl Log {
    /// Read what the FIFO holds (up to 1 MiB a wake, for fairness) and write it.
    /// Some(wait) under RATE_MODE=block when the budget is spent.
    fn drain(&mut self) -> Option<std::time::Duration> {
        let mut buf = vec![0u8; 65536];
        let mut moved = 0usize;
        let block = std::env::var("RATE_MODE").map(|v| v == "block").unwrap_or(false);
        while moved < (1 << 20) {
            if self.rate > 0 && block {
                let now = std::time::Instant::now();
                self.tokens = (self.tokens + now.duration_since(self.refilled).as_secs_f64() * self.rate as f64).min(self.rate as f64);
                self.refilled = now;
                if self.tokens < 4096.0 { return Some(std::time::Duration::from_secs_f64((4096.0 - self.tokens) / self.rate as f64 + 0.05)); }
            }
            let want = if self.rate > 0 && block { (self.tokens as usize).min(buf.len()) } else { buf.len() };
            let n = unsafe { libc::read(self.fd.as_raw_fd(), buf.as_mut_ptr() as *mut _, want) };
            if n <= 0 { return None; } // EAGAIN: empty (opened read-write, so never end of file)
            READS.fetch_add(1, Relaxed);
            let n = n as usize;
            moved += n;
            if self.rate > 0 && block { self.tokens -= n as f64; }
            else if self.rate > 0 {
                let now = std::time::Instant::now();
                self.tokens = (self.tokens + now.duration_since(self.refilled).as_secs_f64() * self.rate as f64).min(self.rate as f64);
                self.refilled = now;
                if self.tokens < n as f64 { DROPPED.fetch_add(n as u64, Relaxed); continue; }
                self.tokens -= n as f64;
            }
            match self.file.write_all(&buf[..n]) {
                Ok(()) => { WRITTEN.fetch_add(n as u64, Relaxed); self.size += n as u64; }
                Err(e) if matches!(e.raw_os_error(), Some(libc::ENOSPC) | Some(libc::EDQUOT) | Some(libc::EFBIG)) => { DROPPED.fetch_add(n as u64, Relaxed); }
                Err(e) => { eprintln!("relay: log {}: {e}", self.fifo); DROPPED.fetch_add(n as u64, Relaxed); }
            }
            if self.cap > 0 && self.size >= self.cap / 2 { self.rotate(); }
        }
        None
    }

    /// Start the next file, then remove the one before the current.
    fn rotate(&mut self) {
        match open_file(&self.dir, &self.name, self.seq + 1) {
            Ok(f) => {
                if self.seq > 1 { let _ = std::fs::remove_file(format!("{}/{}.{}.log", self.dir, self.name, self.seq - 1)); }
                self.file = f; self.seq += 1; self.size = 0;
            }
            Err(e) => eprintln!("relay: log {}: cannot start file {}: {e}", self.fifo, self.seq + 1),
        }
    }
}

/// systemd's notify socket, for the FD store.
fn sd_notify_fd(msg: &str, fd: RawFd) {
    let Ok(p) = std::env::var("NOTIFY_SOCKET") else { return };
    unsafe {
        let s = libc::socket(libc::AF_UNIX, libc::SOCK_DGRAM | libc::SOCK_CLOEXEC, 0);
        let mut addr: libc::sockaddr_un = std::mem::zeroed();
        addr.sun_family = libc::AF_UNIX as u16;
        let b = p.as_bytes();
        for (i, c) in b.iter().enumerate() { addr.sun_path[i] = if i == 0 && *c == b'@' { 0 } else { *c as libc::c_char }; }
        let mut iov = libc::iovec { iov_base: msg.as_ptr() as *mut _, iov_len: msg.len() };
        let mut cbuf = [0u8; 64];
        let mut mh: libc::msghdr = std::mem::zeroed();
        mh.msg_name = &mut addr as *mut _ as *mut _;
        mh.msg_namelen = (std::mem::size_of::<libc::sa_family_t>() + b.len()) as u32;
        mh.msg_iov = &mut iov; mh.msg_iovlen = 1;
        if fd < 0 { libc::sendmsg(s, &mh, 0); libc::close(s); return; }
        mh.msg_control = cbuf.as_mut_ptr() as *mut _; mh.msg_controllen = libc::CMSG_SPACE(4) as _;
        let cm = libc::CMSG_FIRSTHDR(&mh);
        (*cm).cmsg_level = libc::SOL_SOCKET; (*cm).cmsg_type = libc::SCM_RIGHTS; (*cm).cmsg_len = libc::CMSG_LEN(4) as _;
        std::ptr::copy_nonoverlapping(&fd as *const _ as *const u8, libc::CMSG_DATA(cm), 4);
        libc::sendmsg(s, &mh, 0);
        libc::close(s);
    }
}

/// Take FIFO descriptors systemd handed back (LISTEN_FDNAMES "log@<path>"),
/// once at start. `first` is the first fd number systemd passed (3).
pub fn take_inherited(first: RawFd, names: &[String]) {
    let m = INHERITED.get_or_init(|| Mutex::new(HashMap::new()));
    for (i, n) in names.iter().enumerate() {
        if let Some(path) = n.strip_prefix("log@") {
            m.lock().unwrap().insert(path.to_string(), unsafe { OwnedFd::from_raw_fd(first + i as RawFd) });
        }
    }
    if !m.lock().unwrap().is_empty() { eprintln!("relay: {} log FIFOs handed back by systemd", m.lock().unwrap().len()); }
}

/// Start copying a container's FIFO (idempotent by FIFO path).
pub fn start(name: &str, fifo: &str, dir: &str, cap: u64) {
    let c = copier();
    let mut logs = c.logs.lock().unwrap();
    if logs.values().any(|l| l.fifo == fifo) { return; }
    let inherited = INHERITED.get().and_then(|m| m.lock().unwrap().remove(fifo));
    let fd = match inherited {
        Some(fd) => fd,
        None => {
            let p = std::ffi::CString::new(fifo).unwrap();
            // Read-write: never end of file while the shim reopens it, and
            // the FIFO has a reader whatever the shim does.
            let raw = unsafe { libc::open(p.as_ptr(), libc::O_RDWR | libc::O_NONBLOCK | libc::O_CLOEXEC) };
            if raw < 0 { eprintln!("relay: log {fifo}: {}", std::io::Error::last_os_error()); return; }
            let fd = unsafe { OwnedFd::from_raw_fd(raw) };
            if let Some(sz) = env_u64("PIPE_SZ") {
                let r = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETPIPE_SZ, sz as libc::c_int) };
                if r < 0 { eprintln!("relay: log {fifo}: F_SETPIPE_SZ: {}", std::io::Error::last_os_error()); }
            }
            if std::env::var("FDSTORE").is_ok() { sd_notify_fd(&format!("FDSTORE=1\nFDNAME=log@{fifo}"), fd.as_raw_fd()); }
            fd
        }
    };
    let (seq, size) = newest(dir, name);
    let file = match open_file(dir, name, seq) { Ok(f) => f, Err(e) => { eprintln!("relay: log {fifo}: {dir}: {e}"); return } };
    let raw = fd.as_raw_fd();
    let mut ev = libc::epoll_event { events: libc::EPOLLIN as u32, u64: raw as u64 };
    unsafe { libc::epoll_ctl(c.ep.as_raw_fd(), libc::EPOLL_CTL_ADD, raw, &mut ev) };
    let rate = env_u64("RATE").unwrap_or(0);
    logs.insert(raw, Log { fd, fifo: fifo.to_string(), dir: dir.to_string(), name: name.to_string(), cap, seq, file, size, rate, tokens: rate as f64, refilled: std::time::Instant::now() });
}

/// Stop copying the FIFOs of `fifos` (a pod gone): read what they hold first.
pub fn stop(fifos: &[String]) {
    let Some(c) = COPIER.get() else { return };
    let mut logs = c.logs.lock().unwrap();
    let gone: Vec<RawFd> = logs.iter().filter(|(_, l)| fifos.contains(&l.fifo)).map(|(k, _)| *k).collect();
    for k in gone {
        if let Some(mut l) = logs.remove(&k) {
            let _ = l.drain();
            unsafe { libc::epoll_ctl(c.ep.as_raw_fd(), libc::EPOLL_CTL_DEL, k, std::ptr::null_mut()) };
            if std::env::var("FDSTORE").is_ok() { sd_notify_fd(&format!("FDSTOREREMOVE=1\nFDNAME=log@{}", l.fifo), -1); }
        }
    }
}

/// The FIFOs a pod's file names: `"logs": [{"name","fifo","dir","cap"}]`.
pub fn of_pod(v: &serde_json::Value) -> Vec<(String, String, String, u64)> {
    v["logs"].as_array().into_iter().flatten().filter_map(|l| Some((
        l["name"].as_str()?.to_string(), l["fifo"].as_str()?.to_string(), l["dir"].as_str()?.to_string(), l["cap"].as_u64().unwrap_or(0))))
        .collect()
}

//! Shared by the spike's shim and relay: the PROXY protocol v2 header
//! (the one wire format) and a splice loop that moves bytes between two
//! sockets through a pipe, never through user memory.

pub mod logs;
use std::io;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::os::fd::{AsRawFd, RawFd};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::io::Interest;

pub const SIG: &[u8; 12] = b"\r\n\r\n\x00\r\nQUIT\n";
pub const TLV_POD: u8 = 0xE0;
pub const TLV_NAME: u8 = 0xE1;
pub const TLV_NS: u8 = 0xE2;
/// netshim -> relay on an import of every socket of a name: the pod it means.
pub const TLV_TARGET: u8 = 0xE3;
/// relay -> netshim's ingress.sock: which of the pod's path sockets to deliver to.
pub const TLV_SOCK: u8 = 0xE4;

#[derive(Debug, Default, Clone)]
pub struct Header {
    pub src: Option<SocketAddrV4>,
    pub dst: Option<SocketAddrV4>,
    pub tlvs: Vec<(u8, Vec<u8>)>,
}

impl Header {
    pub fn tlv(&self, t: u8) -> Option<&[u8]> {
        self.tlvs.iter().find(|(k, _)| *k == t).map(|(_, v)| v.as_slice())
    }
    pub fn encode(&self) -> Vec<u8> {
        let mut body = Vec::new();
        let fam = match (self.src, self.dst) {
            (Some(s), Some(d)) => {
                body.extend_from_slice(&s.ip().octets());
                body.extend_from_slice(&d.ip().octets());
                body.extend_from_slice(&s.port().to_be_bytes());
                body.extend_from_slice(&d.port().to_be_bytes());
                0x11
            }
            _ => 0x00,
        };
        for (t, v) in &self.tlvs {
            body.push(*t);
            body.extend_from_slice(&(v.len() as u16).to_be_bytes());
            body.extend_from_slice(v);
        }
        let mut out = SIG.to_vec();
        out.push(if fam == 0 { 0x20 } else { 0x21 });
        out.push(fam);
        out.extend_from_slice(&(body.len() as u16).to_be_bytes());
        out.extend_from_slice(&body);
        out
    }
}

/// Read exactly one v2 header (capped at 1 KiB of TLVs) and nothing more.
pub async fn read_header<R: AsyncRead + Unpin>(r: &mut R) -> io::Result<Header> {
    let mut fixed = [0u8; 16];
    r.read_exact(&mut fixed).await?;
    if &fixed[..12] != SIG || fixed[12] >> 4 != 2 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "not PROXY v2"));
    }
    let len = u16::from_be_bytes([fixed[14], fixed[15]]) as usize;
    if len > 1024 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "header too long"));
    }
    let mut body = vec![0u8; len];
    r.read_exact(&mut body).await?;
    let mut h = Header::default();
    let mut off = 0;
    if fixed[13] == 0x11 && len >= 12 {
        let ip = |b: &[u8]| Ipv4Addr::new(b[0], b[1], b[2], b[3]);
        h.src = Some(SocketAddrV4::new(ip(&body[0..4]), u16::from_be_bytes([body[8], body[9]])));
        h.dst = Some(SocketAddrV4::new(ip(&body[4..8]), u16::from_be_bytes([body[10], body[11]])));
        off = 12;
    }
    while off + 3 <= len {
        let t = body[off];
        let l = u16::from_be_bytes([body[off + 1], body[off + 2]]) as usize;
        if off + 3 + l > len {
            break;
        }
        h.tlvs.push((t, body[off + 3..off + 3 + l].to_vec()));
        off += 3 + l;
    }
    Ok(h)
}

pub async fn write_all<W: AsyncWrite + Unpin>(w: &mut W, b: &[u8]) -> io::Result<()> {
    w.write_all(b).await
}

/// Something tokio can wait on for readiness and that has a raw fd.
pub trait Ready: AsRawFd {
    fn ready(&self, i: Interest) -> impl std::future::Future<Output = io::Result<tokio::io::Ready>>;
    fn clear(&self, r: tokio::io::Ready, i: Interest, f: &mut dyn FnMut() -> io::Result<usize>) -> io::Result<usize>;
}
macro_rules! ready_impl {
    ($t:ty) => {
        impl Ready for $t {
            async fn ready(&self, i: Interest) -> io::Result<tokio::io::Ready> {
                <$t>::ready(self, i).await
            }
            fn clear(&self, _r: tokio::io::Ready, i: Interest, f: &mut dyn FnMut() -> io::Result<usize>) -> io::Result<usize> {
                self.try_io(i, || f())
            }
        }
    };
}
ready_impl!(tokio::net::UnixStream);
ready_impl!(tokio::net::TcpStream);

/// How many pipes this process was given smaller than the default.
pub static SMALL_PIPES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::sync::{Mutex, OnceLock};

struct Pipe(RawFd, RawFd);
impl Drop for Pipe {
    fn drop(&mut self) {
        unsafe {
            libc::close(self.0);
            libc::close(self.1);
        }
    }
}

fn env_usize(k: &str) -> Option<usize> {
    std::env::var(k).ok().and_then(|v| v.parse().ok())
}

/// A new pipe, grown to PIPE_SZ when that is set (a refusal is no error).
fn new_pipe() -> io::Result<Pipe> {
    let mut fds = [0; 2];
    if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_NONBLOCK | libc::O_CLOEXEC) } < 0 {
        return Err(io::Error::last_os_error());
    }
    let p = Pipe(fds[0], fds[1]);
    if let Some(sz) = env_usize("PIPE_SZ") {
        unsafe { libc::fcntl(p.1, libc::F_SETPIPE_SZ, sz as libc::c_int) };
    }
    if unsafe { libc::fcntl(p.0, libc::F_GETPIPE_SZ) } < 65536 {
        let n = SMALL_PIPES.fetch_add(1, Relaxed);
        if n == 0 { eprintln!("first pipe smaller than 64 KiB"); }
    }
    Ok(p)
}

fn chunk() -> usize {
    env_usize("PIPE_SZ").unwrap_or(1 << 16)
}

// ---- the pool (POOL=1, the default): no pipe while idle ----

/// The spare pipes (at most one), pipes lent out, connections open.
static POOL: Mutex<Vec<Pipe>> = Mutex::new(Vec::new());
pub static LENT: AtomicUsize = AtomicUsize::new(0);
pub static OPEN: AtomicUsize = AtomicUsize::new(0);
pub static MADE: AtomicUsize = AtomicUsize::new(0);
fn returned() -> &'static tokio::sync::Notify {
    static N: OnceLock<tokio::sync::Notify> = OnceLock::new();
    N.get_or_init(tokio::sync::Notify::new)
}

/// A pipe on loan. Given back with `give_back` once empty; dropped with
/// bytes still in it (its connection closed or was cancelled), it is closed.
struct Lease(Option<Pipe>);
impl Lease {
    /// A pipe, or None at the cap (PIPE_CAP pipes lent): the caller then
    /// carries this chunk through a buffer of its own and waits on no
    /// other connection's receiver.
    fn try_take() -> io::Result<Option<Lease>> {
        if let Some(cap) = env_usize("PIPE_CAP") {
            if LENT.load(Relaxed) >= cap { return Ok(None); }
        }
        Self::take_now().map(Some)
    }
    fn take_now() -> io::Result<Lease> {
        let spare = POOL.lock().unwrap().pop();
        let p = match spare { Some(p) => p, None => { MADE.fetch_add(1, Relaxed); new_pipe()? } };
        LENT.fetch_add(1, Relaxed);
        Ok(Lease(Some(p)))
    }
    fn fds(&self) -> (RawFd, RawFd) {
        let p = self.0.as_ref().unwrap();
        (p.0, p.1)
    }
    /// Return an empty pipe: kept as the spare if there is none, else closed.
    fn give_back(mut self) {
        let p = self.0.take().unwrap();
        let mut pool = POOL.lock().unwrap();
        if pool.is_empty() { pool.push(p); }
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        LENT.fetch_sub(1, Relaxed);
        returned().notify_waiters();
        // self.0 still Some: bytes left in it; the Pipe closes here
    }
}

/// Buffers in use at the cap (16 KiB each), for the relay's metrics.
pub static BUFFERED: AtomicUsize = AtomicUsize::new(0);
const BUF: usize = 16 * 1024;

/// Has the sending side hung up? (poll for POLLRDHUP/POLLHUP, no wait)
fn hung_up(fd: RawFd) -> bool {
    let mut p = libc::pollfd { fd, events: libc::POLLRDHUP, revents: 0 };
    unsafe { libc::poll(&mut p, 1, 0) };
    p.revents & (libc::POLLRDHUP | libc::POLLHUP | libc::POLLERR) != 0
}

/// Wait until `b` takes bytes. A transfer whose sender (`a`) has closed and
/// whose receiver then takes nothing for IDLE_CLOSE seconds (default 60) is
/// given up: Err closes the connection, and a pipe still holding bytes with it.
async fn writable_or_give_up<A: Ready, B: Ready>(a: &A, b: &B, idle: &mut std::time::Duration) -> io::Result<tokio::io::Ready> {
    let limit = std::time::Duration::from_secs(env_usize("IDLE_CLOSE").unwrap_or(60) as u64);
    loop {
        match tokio::time::timeout(std::time::Duration::from_secs(1), b.ready(Interest::WRITABLE)).await {
            Ok(r) => return r,
            Err(_) => {
                if hung_up(a.as_raw_fd()) {
                    *idle += std::time::Duration::from_secs(1);
                    if *idle >= limit {
                        return Err(io::Error::new(io::ErrorKind::TimedOut, "sender closed, receiver idle"));
                    }
                }
            }
        }
    }
}

/// A failed write to a direction's destination, told apart from a failed
/// read of its source (spike 31b's join rule).
#[derive(Debug)]
struct WriteFailed(io::Error);
impl std::fmt::Display for WriteFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { write!(f, "write: {}", self.0) }
}
impl std::error::Error for WriteFailed {}
fn wrote(e: io::Error) -> io::Error { io::Error::new(e.kind(), WriteFailed(e)) }
fn is_write(e: &io::Error) -> bool { e.get_ref().map(|i| i.is::<WriteFailed>()).unwrap_or(false) }

async fn splice_pooled<A: Ready, B: Ready>(a: &A, b: &B) -> io::Result<u64> {
    let flags = libc::SPLICE_F_MOVE | libc::SPLICE_F_NONBLOCK;
    let mut total = 0u64;
    loop {
        let r = a.ready(Interest::READABLE).await?;
        let Some(lease) = Lease::try_take()? else {
            // At the cap: this chunk goes through a 16 KiB buffer of the
            // connection's own; the next chunk may find a pipe free.
            let mut buf = vec![0u8; BUF];
            BUFFERED.fetch_add(1, Relaxed);
            let res = async {
                let n = match a.clear(r, Interest::READABLE, &mut || {
                    let n = unsafe { libc::read(a.as_raw_fd(), buf.as_mut_ptr() as *mut _, BUF) };
                    if n < 0 { Err(io::Error::last_os_error()) } else { Ok(n as usize) }
                }) {
                    Ok(n) => n,
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Ok(None),
                    Err(e) => return Err(e),
                };
                if n == 0 { return Ok(Some(0)); }
                let (mut off, mut idle) = (0usize, std::time::Duration::ZERO);
                while off < n {
                    let r = writable_or_give_up(a, b, &mut idle).await?;
                    match b.clear(r, Interest::WRITABLE, &mut || {
                        let m = unsafe { libc::write(b.as_raw_fd(), buf[off..n].as_ptr() as *const _, n - off) };
                        if m < 0 { Err(io::Error::last_os_error()) } else { Ok(m as usize) }
                    }) {
                        Ok(m) => { off += m; idle = std::time::Duration::ZERO; }
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => continue,
                        Err(e) => return Err(wrote(e)),
                    }
                }
                Ok(Some(n))
            }.await;
            BUFFERED.fetch_sub(1, Relaxed);
            match res? {
                None => continue,
                Some(0) => { unsafe { libc::shutdown(b.as_raw_fd(), libc::SHUT_WR) }; return Ok(total) }
                Some(n) => { total += n as u64; continue }
            }
        };
        let (pr, pw) = lease.fds();
        let n = match a.clear(r, Interest::READABLE, &mut || {
            let n = unsafe { libc::splice(a.as_raw_fd(), std::ptr::null_mut(), pw, std::ptr::null_mut(), chunk(), flags) };
            if n < 0 { Err(io::Error::last_os_error()) } else { Ok(n as usize) }
        }) {
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => { lease.give_back(); continue }
            Err(e) => { lease.give_back(); return Err(e) }
        };
        if n == 0 {
            lease.give_back();
            unsafe { libc::shutdown(b.as_raw_fd(), libc::SHUT_WR) };
            return Ok(total);
        }
        let (mut left, mut idle) = (n, std::time::Duration::ZERO);
        while left > 0 {
            let r = writable_or_give_up(a, b, &mut idle).await?; // on Err the lease drops with bytes: closed
            match b.clear(r, Interest::WRITABLE, &mut || {
                let m = unsafe { libc::splice(pr, std::ptr::null_mut(), b.as_raw_fd(), std::ptr::null_mut(), left, flags) };
                if m < 0 { Err(io::Error::last_os_error()) } else { Ok(m as usize) }
            }) {
                Ok(m) => { left -= m; idle = std::time::Duration::ZERO; }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => continue,
                Err(e) => return Err(wrote(e)),
            }
        }
        lease.give_back();
        total += n as u64;
    }
}

// ---- unpooled (POOL=0): a pipe each way for the connection's life ----

/// Move bytes from `a` to `b` with splice(2) through a pipe until EOF,
/// then shut `b`'s write side.
pub async fn splice_one<A: Ready, B: Ready>(a: &A, b: &B) -> io::Result<u64> {
    let p = new_pipe()?;
    MADE.fetch_add(1, Relaxed);
    let flags = libc::SPLICE_F_MOVE | libc::SPLICE_F_NONBLOCK;
    let mut total = 0u64;
    loop {
        let r = a.ready(Interest::READABLE).await?;
        let n = match a.clear(r, Interest::READABLE, &mut || {
            let n = unsafe { libc::splice(a.as_raw_fd(), std::ptr::null_mut(), p.1, std::ptr::null_mut(), chunk(), flags) };
            if n < 0 { Err(io::Error::last_os_error()) } else { Ok(n as usize) }
        }) {
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => continue,
            Err(e) => return Err(e),
        };
        if n == 0 {
            unsafe { libc::shutdown(b.as_raw_fd(), libc::SHUT_WR) };
            return Ok(total);
        }
        let mut left = n;
        while left > 0 {
            let r = b.ready(Interest::WRITABLE).await?;
            match b.clear(r, Interest::WRITABLE, &mut || {
                let m = unsafe { libc::splice(p.0, std::ptr::null_mut(), b.as_raw_fd(), std::ptr::null_mut(), left, flags) };
                if m < 0 { Err(io::Error::last_os_error()) } else { Ok(m as usize) }
            }) {
                Ok(m) => left -= m,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => continue,
                Err(e) => return Err(wrote(e)),
            }
        }
        total += n as u64;
    }
}

/// Run both directions until each has ended (JOIN=split, the default):
/// - an end of file on a read ends its direction alone, the other side shut
///   for writing, so bytes still moving the other way arrive;
/// - a failed write (EPIPE) ends its direction alone, and the other
///   direction goes on reading the far end that refused the write, which may
///   have sent a reply before it closed (spike 19);
/// - a failed read (ECONNRESET) closes both sockets at once. A unix socket
///   reports the reset only once the bytes its peer sent have been read, and
///   a direction writes out what it read before reading again, so nothing
///   sent is lost; after a reset nothing more comes from that side, and the
///   other direction would wait on a caller waiting for a reply (spike 31b).
/// JOIN=any closes both on any error; JOIN=old ends a failing direction
/// alone whatever failed. The idle rule's give-up closes both in every mode.
async fn both<X, Y>(x: X, y: Y) -> io::Result<()>
where X: std::future::Future<Output = io::Result<u64>>, Y: std::future::Future<Output = io::Result<u64>> {
    tokio::pin!(x);
    tokio::pin!(y);
    let (mut dx, mut dy) = (false, false);
    let mode = std::env::var("JOIN").unwrap_or_else(|_| if std::env::var("OLD_JOIN").is_ok() { "old".into() } else { "split".into() });
    let give_up = |r: &io::Result<u64>| match r {
        Ok(_) => false,
        Err(e) if e.kind() == io::ErrorKind::TimedOut && !is_write(e) => true,
        Err(e) => match mode.as_str() { "any" => true, "old" => false, _ => !is_write(e) },
    };
    while !(dx && dy) {
        tokio::select! {
            r = &mut x, if !dx => { dx = true; if give_up(&r) { return r.map(|_| ()); } }
            r = &mut y, if !dy => { dy = true; if give_up(&r) { return r.map(|_| ()); } }
        }
    }
    Ok(())
}

/// Both directions: pooled splice (default), splice with a pipe each way
/// for the connection's life (POOL=0), or copied through user memory
/// (SPLICE=0, COPY_BUF bytes). With DROP_SPARE=1 (netshim) the spare pipe is
/// closed when the last connection closes.
pub async fn join<A, B>(a: A, b: B) -> io::Result<()>
where
    A: Ready + AsyncRead + AsyncWrite + Unpin,
    B: Ready + AsyncRead + AsyncWrite + Unpin,
{
    if std::env::var("SPLICE").map(|v| v == "0").unwrap_or(false) {
        let (mut a, mut b) = (a, b);
        let sz = env_usize("COPY_BUF").unwrap_or(8192);
        tokio::io::copy_bidirectional_with_sizes(&mut a, &mut b, sz, sz).await?;
        return Ok(());
    }
    OPEN.fetch_add(1, Relaxed);
    let pooled = std::env::var("POOL").map(|v| v != "0").unwrap_or(true);
    let res = if pooled {
        both(splice_pooled(&a, &b), splice_pooled(&b, &a)).await
    } else {
        both(splice_one(&a, &b), splice_one(&b, &a)).await
    };
    if OPEN.fetch_sub(1, Relaxed) == 1 && std::env::var("DROP_SPARE").is_ok() {
        POOL.lock().unwrap().clear();
    }
    res
}

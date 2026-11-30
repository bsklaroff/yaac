//! Spike 31: a stand-in for pamird's API over gRPC (tonic).
//!   --api <path>   the namespace's api.sock: every connection opens with the
//!                  relay's PROXY v2 stamp, read before HTTP/2; each call on it
//!                  knows the calling pod from the stamp.
//!   --host <path>  host.sock: no stamp; the caller is SO_PEERCRED.
//!   --raw <path>   a plain stamped socket for comparisons: after the stamp,
//!                  'E' echoes, 'F'+u64 floods that many zero bytes.
//! Reflection is on (grpcurl needs no schema). An exec runs `ctr t exec` on
//! a pty (tty) or pipes, so the command really runs through containerd.
use pamir_net_spike::{read_header, TLV_NS, TLV_POD};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::task::{Context, Poll};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{UnixListener, UnixStream};
use tokio_stream::wrappers::ReceiverStream;
use tonic::{transport::server::Connected, Request, Response, Status, Streaming};

pub mod pb {
    tonic::include_proto!("pamir.v1");
    pub const DESCRIPTOR: &[u8] = tonic::include_file_descriptor_set!("pamir_descriptor");
}
use pb::pamir_server::{Pamir, PamirServer};
use pb::*;

static CONN: AtomicU64 = AtomicU64::new(0);
fn now_ns() -> i64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos() as i64 }
fn log(s: String) { eprintln!("{:.3} {s}", now_ns() as f64 / 1e9); }

/// Who is on a connection, fixed when it was accepted.
#[derive(Clone, Debug)]
pub struct ConnInfo { caller: String, conn: u64 }

/// A unix connection carrying what was learned about it at accept.
pub struct Conn { s: UnixStream, info: ConnInfo }
impl Connected for Conn {
    type ConnectInfo = ConnInfo;
    fn connect_info(&self) -> ConnInfo { self.info.clone() }
}
impl AsyncRead for Conn {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, b: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> { Pin::new(&mut self.s).poll_read(cx, b) }
}
impl AsyncWrite for Conn {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, b: &[u8]) -> Poll<std::io::Result<usize>> { Pin::new(&mut self.s).poll_write(cx, b) }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> { Pin::new(&mut self.s).poll_flush(cx) }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> { Pin::new(&mut self.s).poll_shutdown(cx) }
}

fn bind(p: &str, mode: u32) -> UnixListener {
    let _ = std::fs::remove_file(p);
    let l = UnixListener::bind(p).unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode)).unwrap();
    l
}

/// Accept connections; read each one's stamp (or its peer's credentials) in
/// a task of its own, so a slow peer holds up no other, then hand it to tonic.
fn incoming(l: UnixListener, stamped: bool) -> ReceiverStream<std::io::Result<Conn>> {
    let (tx, rx) = tokio::sync::mpsc::channel(64);
    tokio::spawn(async move {
        loop {
            let Ok((mut s, _)) = l.accept().await else { continue };
            let tx = tx.clone();
            tokio::spawn(async move {
                let conn = CONN.fetch_add(1, Relaxed) + 1;
                let caller = if stamped {
                    match tokio::time::timeout(std::time::Duration::from_secs(10), read_header(&mut s)).await {
                        Ok(Ok(h)) => {
                            let g = |t| h.tlv(t).map(|v| String::from_utf8_lossy(v).to_string()).unwrap_or_default();
                            format!("pod {}/{}", g(TLV_NS), g(TLV_POD))
                        }
                        _ => { log(format!("conn {conn}: no stamp, closed")); return; }
                    }
                } else {
                    match s.peer_cred() { Ok(c) => format!("uid {} gid {} pid {:?}", c.uid(), c.gid(), c.pid()), Err(e) => format!("peer_cred: {e}") }
                };
                log(format!("conn {conn}: {caller}"));
                let _ = tx.send(Ok(Conn { s, info: ConnInfo { caller, conn } })).await;
            });
        }
    });
    ReceiverStream::new(rx)
}

fn who<T>(r: &Request<T>) -> ConnInfo {
    r.extensions().get::<ConnInfo>().cloned().unwrap_or(ConnInfo { caller: "unknown".into(), conn: 0 })
}

fn cid(pod: &str, ctr: &str) -> String {
    use sha2::{Digest, Sha256};
    let d = Sha256::digest(format!("ns1/{pod}/{ctr}").as_bytes());
    d.iter().map(|b| format!("{b:02x}")).collect::<String>()[..24].to_string()
}

fn fake_pod(i: i32, ns: &str) -> Pod {
    let s = |p: &str, n: usize| (0..n).map(|k| format!("{p}-{k}-{}", "x".repeat(24))).collect::<Vec<_>>();
    let container = |name: &str| Container {
        name: name.into(),
        image: format!("registry.local/project-{i}/workspace@sha256:{}", "0123456789abcdef".repeat(4)),
        args: vec!["/usr/local/bin/agent".into(), "--project".into(), format!("project-{i}"), "--listen".into(), "/run/pod/agent.sock".into(), "--verbose".into()],
        env: (0..25).map(|k| format!("ENV_VARIABLE_{k}=value-{k}-{}", "v".repeat(30))).collect(),
        mounts: (0..6).map(|k| Mount { source: format!("/var/lib/pamir/volumes/project-{i}/vol-{k}"), destination: format!("/workspace/mount-{k}"), readonly: k % 2 == 0 }).collect(),
        memory_bytes: 8 << 30,
    };
    Pod {
        namespace: ns.into(), id: format!("workspace-{i:05}"),
        labels: (0..8).map(|k| (format!("yaac.dev/label-{k}"), format!("value-{k}-{i}"))).collect(),
        containers: vec![container("netshim"), container("workspace"), container("tree")],
        phase: "Running".into(), started_unix: 1_796_000_000 + i as i64,
        sockets: vec![Socket { name: "stream".into(), callers: s("pod:server", 2) }, Socket { name: "agent".into(), callers: s("pod:server", 1) }],
        imports: vec![Import { name: "api".into(), pod: "".into(), socket: "api".into() }, Import { name: "registry".into(), pod: "registry".into(), socket: "push".into() }],
    }
}

#[derive(Default)]
struct Api;

type Out<T> = Pin<Box<dyn tokio_stream::Stream<Item = Result<T, Status>> + Send>>;

#[tonic::async_trait]
impl Pamir for Api {
    async fn who_am_i(&self, r: Request<WhoAmIRequest>) -> Result<Response<WhoAmIResponse>, Status> {
        let w = who(&r);
        log(format!("WhoAmI on conn {} from {}", w.conn, w.caller));
        Ok(Response::new(WhoAmIResponse { caller: w.caller, connection: w.conn.to_string() }))
    }

    async fn list_pods(&self, r: Request<ListPodsRequest>) -> Result<Response<ListPodsResponse>, Status> {
        let w = who(&r);
        let q = r.into_inner();
        let resp = ListPodsResponse { pods: (0..q.count).map(|i| fake_pod(i, &q.namespace)).collect() };
        log(format!("ListPods {} pods on conn {} from {}: {} bytes encoded", q.count, w.conn, w.caller, prost::Message::encoded_len(&resp)));
        Ok(Response::new(resp))
    }

    type ListPodsStreamStream = Out<PodListItem>;
    async fn list_pods_stream(&self, r: Request<ListPodsRequest>) -> Result<Response<Self::ListPodsStreamStream>, Status> {
        let w = who(&r);
        let q = r.into_inner();
        log(format!("ListPodsStream {} pods on conn {} from {}", q.count, w.conn, w.caller));
        let (tx, rx) = tokio::sync::mpsc::channel(64);
        tokio::spawn(async move {
            for i in 0..q.count {
                if tx.send(Ok(PodListItem { item: Some(pod_list_item::Item::Pod(fake_pod(i, &q.namespace))) })).await.is_err() { return; }
            }
            let _ = tx.send(Ok(PodListItem { item: Some(pod_list_item::Item::Version("v42".into())) })).await;
        });
        Ok(Response::new(Box::pin(ReceiverStream::new(rx))))
    }

    type WatchStream = Out<Event>;
    async fn watch(&self, r: Request<WatchRequest>) -> Result<Response<Self::WatchStream>, Status> {
        let w = who(&r);
        let q = r.into_inner();
        log(format!("Watch every {} ms on conn {} from {}", q.interval_ms, w.conn, w.caller));
        let (tx, rx) = tokio::sync::mpsc::channel(16);
        tokio::spawn(async move {
            if q.interval_ms <= 0 { tx.closed().await; log(format!("Watch on conn {} ended by the client", w.conn)); return; }
            let mut t = tokio::time::interval(std::time::Duration::from_millis(q.interval_ms as u64));
            let mut seq = 0;
            loop {
                tokio::select! {
                    _ = t.tick() => {}
                    _ = tx.closed() => { log(format!("Watch on conn {} ended by the client", w.conn)); return; }
                }
                seq += 1;
                if tx.send(Ok(Event { seq, sent_unix_nanos: now_ns(), kind: "tick".into(), pod: w.caller.clone() })).await.is_err() { return; }
            }
        });
        Ok(Response::new(Box::pin(ReceiverStream::new(rx))))
    }

    type ExecStream = Out<ExecOutput>;
    async fn exec(&self, r: Request<Streaming<ExecInput>>) -> Result<Response<Self::ExecStream>, Status> {
        let w = who(&r);
        let mut input = r.into_inner();
        let Some(Ok(ExecInput { msg: Some(exec_input::Msg::Start(st)) })) = input.message().await.transpose() else {
            return Err(Status::invalid_argument("the first message must start the command"));
        };
        let id = format!("x{}", now_ns() % 1_000_000_000);
        let c = cid(&st.pod, &st.container);
        log(format!("Exec {id} {:?} tty={} in {}/{} on conn {} from {}", st.argv, st.tty, st.pod, st.container, w.conn, w.caller));
        let (tx, rx) = tokio::sync::mpsc::channel::<Result<ExecOutput, Status>>(64);
        let mut cmd = std::process::Command::new("ctr");
        cmd.args(["-n", "ns1", "t", "exec"]);
        if st.tty { cmd.arg("-t"); }
        cmd.args(["--exec-id", &id, &c]).args(&st.argv);
        let out = |m| Ok(ExecOutput { msg: Some(m) });
        // The client cancelling drops the response stream (its request stream
        // just ends, like a half-close): that, before the command exits, kills it.
        let exited = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let done = std::sync::Arc::new(tokio::sync::Notify::new());
        {
            let (txw, ex, c2, id2, dn) = (tx.clone(), exited.clone(), c.clone(), id.clone(), done.clone());
            tokio::spawn(async move {
                // stands down once the command has exited, so its sender goes
                tokio::select! { _ = txw.closed() => {}, _ = dn.notified() => return }
                if !ex.load(Relaxed) {
                    log(format!("Exec {id2}: the client cancelled (response stream dropped), killing the command"));
                    let _ = std::process::Command::new("ctr").args(["-n", "ns1", "t", "kill", "--exec-id", &id2, "-s", "SIGKILL", &c2]).status();
                }
            });
        }
        if st.tty {
            // a pty of the stand-in's: ctr sees a terminal, puts the container's
            // console in raw mode and passes window changes (SIGWINCH) on.
            let (mut m, mut sl) = (0, 0);
            let ws = libc::winsize { ws_row: st.size.map(|s| s.rows as u16).unwrap_or(24), ws_col: st.size.map(|s| s.cols as u16).unwrap_or(80), ws_xpixel: 0, ws_ypixel: 0 };
            if unsafe { libc::openpty(&mut m, &mut sl, std::ptr::null_mut(), std::ptr::null(), &ws) } != 0 { return Err(Status::internal("openpty")); }
            let master = unsafe { OwnedFd::from_raw_fd(m) };
            let slave = unsafe { OwnedFd::from_raw_fd(sl) };
            use std::os::unix::process::CommandExt;
            let sfd = slave.as_raw_fd();
            unsafe { cmd.pre_exec(move || { libc::setsid(); libc::ioctl(sfd, libc::TIOCSCTTY, 0); for t in 0..3 { libc::dup2(sfd, t); } Ok(()) }); }
            let mut child = cmd.spawn().map_err(|e| Status::internal(e.to_string()))?;
            drop(slave);
            let mfd = master.as_raw_fd();
            let rd = master.try_clone().unwrap();
            let tx2 = tx.clone();
            std::thread::spawn(move || {
                let mut f = std::fs::File::from(rd);
                let mut b = [0u8; 32768];
                loop {
                    match std::io::Read::read(&mut f, &mut b) { Ok(0) | Err(_) => break, Ok(n) => { if tx2.blocking_send(out(exec_output::Msg::Stdout(b[..n].to_vec()))).is_err() { break; } } }
                }
            });
            let wr = master.try_clone().unwrap();
            let (c2, id2) = (c.clone(), id.clone());
            tokio::spawn(async move {
                let mut f = std::fs::File::from(wr);
                loop {
                    match input.message().await {
                        Ok(Some(ExecInput { msg: Some(exec_input::Msg::Input(b)) })) => { let _ = std::io::Write::write_all(&mut f, &b); }
                        Ok(Some(ExecInput { msg: Some(exec_input::Msg::Resize(s)) })) => {
                            let ws = libc::winsize { ws_row: s.rows as u16, ws_col: s.cols as u16, ws_xpixel: 0, ws_ypixel: 0 };
                            unsafe { libc::ioctl(mfd, libc::TIOCSWINSZ, &ws) };
                        }
                        Ok(Some(ExecInput { msg: Some(exec_input::Msg::EndOfInput(_)) })) => { let _ = std::io::Write::write_all(&mut f, &[4]); }
                        Ok(Some(_)) => {}
                        Ok(None) => break, // the client half-closed: the command runs on
                        Err(e) => {
                            log(format!("Exec {id2}: the client went away ({}), killing the command", e.code()));
                            let _ = std::process::Command::new("ctr").args(["-n", "ns1", "t", "kill", "--exec-id", &id2, "-s", "SIGKILL", &c2]).status();
                            break;
                        }
                    }
                }
            });
            let (id3, ex3, dn3) = (id.clone(), exited.clone(), done.clone());
            tokio::spawn(async move {
                let st = tokio::task::spawn_blocking(move || child.wait()).await.unwrap();
                let code = st.map(|s| s.code().unwrap_or(-1)).unwrap_or(-1);
                ex3.store(true, Relaxed);
                tokio::time::sleep(std::time::Duration::from_millis(20)).await; // let the last output go first
                log(format!("Exec {id3} exited {code}"));
                let _ = tx.send(out(exec_output::Msg::ExitStatus(code))).await;
                dn3.notify_one();
                drop(master);
            });
        } else {
            let mut child = tokio::process::Command::from(cmd).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(false).spawn().map_err(|e| Status::internal(e.to_string()))?;
            let mut so = child.stdout.take().unwrap();
            let mut se = child.stderr.take().unwrap();
            let mut si = child.stdin.take();
            let (t1, t2) = (tx.clone(), tx.clone());
            let o = tokio::spawn(async move { let mut b = vec![0u8; 65536]; while let Ok(n) = so.read(&mut b).await { if n == 0 || t1.send(out(exec_output::Msg::Stdout(b[..n].to_vec()))).await.is_err() { break; } } });
            let e = tokio::spawn(async move { let mut b = vec![0u8; 65536]; while let Ok(n) = se.read(&mut b).await { if n == 0 || t2.send(out(exec_output::Msg::Stderr(b[..n].to_vec()))).await.is_err() { break; } } });
            // a weak sender: the input loop must not keep the response stream open
            let (c2, id2, tx3) = (c.clone(), id.clone(), tx.downgrade());
            tokio::spawn(async move {
                loop {
                    match input.message().await {
                        Ok(Some(ExecInput { msg: Some(exec_input::Msg::Input(b)) })) => { if let Some(s) = si.as_mut() { let _ = s.write_all(&b).await; } }
                        Ok(Some(ExecInput { msg: Some(exec_input::Msg::Resize(_)) })) => {
                            log(format!("Exec {id2}: a resize without a terminal, refused"));
                            if let Some(t) = tx3.upgrade() { let _ = t.send(Err(Status::failed_precondition("the command has no terminal to resize"))).await; }
                            let _ = std::process::Command::new("ctr").args(["-n", "ns1", "t", "kill", "--exec-id", &id2, "-s", "SIGKILL", &c2]).status();
                            break;
                        }
                        Ok(Some(ExecInput { msg: Some(exec_input::Msg::EndOfInput(_)) })) => { si = None; }
                        Ok(Some(_)) => {}
                        Ok(None) => break,
                        Err(err) => {
                            log(format!("Exec {id2}: the client went away ({}), killing the command", err.code()));
                            let _ = std::process::Command::new("ctr").args(["-n", "ns1", "t", "kill", "--exec-id", &id2, "-s", "SIGKILL", &c2]).status();
                            break;
                        }
                    }
                }
            });
            let (id3, ex3, dn3) = (id.clone(), exited.clone(), done.clone());
            tokio::spawn(async move {
                let st = child.wait().await;
                ex3.store(true, Relaxed);
                let _ = o.await; let _ = e.await;
                let code = st.map(|s| s.code().unwrap_or(-1)).unwrap_or(-1);
                log(format!("Exec {id3} exited {code}"));
                let _ = tx.send(out(exec_output::Msg::ExitStatus(code))).await;
                dn3.notify_one();
            });
        }
        Ok(Response::new(Box::pin(ReceiverStream::new(rx))))
    }

    type EchoStream = Out<Chunk>;
    async fn echo(&self, r: Request<Streaming<Chunk>>) -> Result<Response<Self::EchoStream>, Status> {
        let mut input = r.into_inner();
        let (tx, rx) = tokio::sync::mpsc::channel(64);
        tokio::spawn(async move { while let Ok(Some(c)) = input.message().await { if tx.send(Ok(c)).await.is_err() { break; } } });
        Ok(Response::new(Box::pin(ReceiverStream::new(rx))))
    }
}

/// The plain comparison socket: stamped, then 'E' echo or 'F'+u64 flood.
async fn raw(l: UnixListener) {
    loop {
        let Ok((mut s, _)) = l.accept().await else { continue };
        tokio::spawn(async move {
            if read_header(&mut s).await.is_err() { return; }
            let mut k = [0u8; 1];
            if s.read_exact(&mut k).await.is_err() { return; }
            if k[0] == b'F' {
                let mut n = [0u8; 8];
                if s.read_exact(&mut n).await.is_err() { return; }
                let mut left = u64::from_be_bytes(n);
                let b = vec![0u8; 65536];
                while left > 0 { let m = left.min(b.len() as u64) as usize; if s.write_all(&b[..m]).await.is_err() { return; } left -= m as u64; }
                let _ = s.shutdown().await;
            } else {
                let (mut r, mut w) = s.into_split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            }
        });
    }
}

/// systemd's notify socket: READY=1 and WATCHDOG=1 datagrams.
fn sd_notify(msg: &str) {
    if let Ok(p) = std::env::var("NOTIFY_SOCKET") {
        let s = std::os::unix::net::UnixDatagram::unbound().unwrap();
        let p = if let Some(a) = p.strip_prefix('@') { format!("\0{a}") } else { p };
        let _ = if p.starts_with('\0') {
            use std::os::linux::net::SocketAddrExt;
            s.send_to_addr(msg.as_bytes(), &std::os::unix::net::SocketAddr::from_abstract_name(&p.as_bytes()[1..]).unwrap())
        } else { s.send_to(msg.as_bytes(), &p) };
    }
}
fn status_line(k: &str) -> String {
    std::fs::read_to_string("/proc/self/status").unwrap_or_default().lines().find(|l| l.starts_with(k)).unwrap_or("").split_whitespace().skip(1).collect::<Vec<_>>().join(" ")
}

/// Spike 31b: MLOCK=1 locks the process's memory; NOTIFY=loop sends the
/// watchdog's notify from a task on the serving runtime, NOTIFY=thread from an
/// OS thread of its own; SIGUSR1 blocks every worker of the runtime (a hung
/// serving loop) with the process otherwise alive; GAPLOG=<file> logs the gap
/// between notifies.
fn supervision() {
    if std::env::var("MLOCK").is_ok() {
        let r = unsafe { libc::mlockall(libc::MCL_CURRENT | libc::MCL_FUTURE) };
        log(format!("mlockall: {} (VmLck {}, VmRSS {})", if r == 0 { "ok".to_string() } else { std::io::Error::last_os_error().to_string() }, status_line("VmLck"), status_line("VmRSS")));
    }
    let every = std::env::var("WATCHDOG_USEC").ok().and_then(|v| v.parse::<u64>().ok()).map(|u| std::time::Duration::from_micros(u / 2));
    let gaplog = std::env::var("GAPLOG").ok();
    let beat = move |last: &mut std::time::Instant, f: &mut Option<std::fs::File>| {
        sd_notify("WATCHDOG=1");
        if let Some(f) = f { use std::io::Write; let _ = writeln!(f, "{:.3} {:.1}", now_ns() as f64 / 1e9, last.elapsed().as_secs_f64() * 1000.0); }
        *last = std::time::Instant::now();
    };
    if let Some(d) = every {
        let mode = std::env::var("NOTIFY").unwrap_or("loop".into());
        log(format!("watchdog: notify every {d:?} from the {mode}"));
        let mut f = gaplog.map(|p| std::fs::OpenOptions::new().create(true).append(true).open(p).unwrap());
        if mode == "thread" {
            std::thread::spawn(move || { let mut last = std::time::Instant::now(); loop { std::thread::sleep(d); beat(&mut last, &mut f); } });
        } else {
            tokio::spawn(async move { let mut last = std::time::Instant::now(); let mut t = tokio::time::interval(d); loop { t.tick().await; beat(&mut last, &mut f); } });
        }
    }
    tokio::spawn(async {
        let mut s = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::user_defined1()).unwrap();
        s.recv().await;
        let n = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4) * 2;
        log(format!("SIGUSR1: blocking the runtime's workers ({n} tasks that sleep without yielding)"));
        for _ in 0..n { tokio::spawn(async { loop { std::thread::sleep(std::time::Duration::from_secs(3600)); } }); }
    });
    if std::env::var("MLOCK").is_ok() {
        tokio::spawn(async { loop { tokio::time::sleep(std::time::Duration::from_secs(5)).await; log(format!("VmLck {}, VmRSS {}", status_line("VmLck"), status_line("VmRSS"))); } });
    }
}

#[tokio::main]
async fn main() {
    supervision();
    let a: Vec<String> = std::env::args().collect();
    let arg = |k: &str| a.iter().position(|x| x == k).map(|i| a[i + 1].clone());
    let refl = || tonic_reflection::server::Builder::configure().register_encoded_file_descriptor_set(pb::DESCRIPTOR).build_v1().unwrap();
    // --window <bytes>: HTTP/2 stream and connection windows (default 64 KiB)
    let win: Option<u32> = arg("--window").map(|w| w.parse().unwrap());
    let builder = move || tonic::transport::Server::builder().initial_stream_window_size(win).initial_connection_window_size(win);
    let mut tasks = Vec::new();
    if let Some(p) = arg("--api") {
        let l = bind(&p, 0o660);
        if let Some(g) = arg("--group") { let c = std::ffi::CString::new(p.clone()).unwrap(); unsafe { libc::chown(c.as_ptr(), 0, g.parse().unwrap()) }; }
        log(format!("api on {p} (stamped)"));
        let (s, r) = (PamirServer::new(Api), refl());
        tasks.push(tokio::spawn(async move { builder().add_service(s).add_service(r).serve_with_incoming(incoming(l, true)).await.unwrap() }));
    }
    if let Some(p) = arg("--host") {
        let l = bind(&p, 0o600);
        log(format!("host on {p} (SO_PEERCRED)"));
        let (s, r) = (PamirServer::new(Api), refl());
        tasks.push(tokio::spawn(async move { builder().add_service(s).add_service(r).serve_with_incoming(incoming(l, false)).await.unwrap() }));
    }
    if let Some(p) = arg("--raw") {
        let l = bind(&p, 0o660);
        if let Some(g) = arg("--group") { let c = std::ffi::CString::new(p.clone()).unwrap(); unsafe { libc::chown(c.as_ptr(), 0, g.parse().unwrap()) }; }
        tasks.push(tokio::spawn(raw(l)));
    }
    sd_notify("READY=1");
    for t in tasks { let _ = t.await; }
}

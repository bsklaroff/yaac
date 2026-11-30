//! Spike 2's relay: reads the pod files the node program writes under a
//! directory and decides every connection from them, never asking.
//! For each pod: binds `egress.sock` in its socket directory and delivers
//! each connection to the pod's broker stamped with the pod's id and
//! namespace (from where it arrived) and the shim's destination and name;
//! binds `import-<name>.sock` for each import and carries it to the
//! target pod's socket only if that socket's caller list names the pod.
//! Optionally serves `egress` pods' DNS from inside the floor's network
//! namespace, forwarding to the host's resolver over UDP and TCP.
//!
//! An import that names only a socket (`{"name","socket"}`, no pod) leads to
//! that socket in every pod of the namespace that declares it and lists the
//! importer as a caller. The relay binds `control.sock` in each pod's
//! directory; netshim holds one connection to it, and the relay pushes, as
//! a JSON line `{"import":<name>,"pods":[...]}`, each import's target list
//! on connect and again whenever it changes. netshim keeps one socket file
//! per target and names the target on each connection.
//!
//! The relay learns of changes to its directory by inotify. READ=all (the
//! default) reads every file on any wake; READ=named reads only the files the
//! events name, and every file only at start and on IN_Q_OVERFLOW. TIMING=1
//! logs how long each wake keeps the thread from carrying connections.
//!
//! Spike 15 (machines): with `--tunnel <ip>` the relay listens on <ip>:7000
//! (it runs inside the tunnel's network namespace) for connections carried
//! from another machine's relay, and serves only the pods whose `node` is
//! <ip> (or that name none). A pod file may name `node` (where the pod runs)
//! and `broker_node` (where its broker runs); a connection to a pod or
//! broker on another node is a TCP connection to that node's relay, with
//! the stamp in front and TLV 0xE5 saying egress or import. The receiving
//! relay delivers it only if the stamped pod is placed on the node whose
//! tunnel address it came from. With `--control <ip>` (a worker) it accepts
//! only from the control node. PEER_TIMEOUT=<s> sets TCP keepalive and
//! TCP_USER_TIMEOUT on the relays' connections.
//!
//! usage: relay <pod-file-dir> [--resolver <netns-path> <ip>] [--tunnel <ip> [--control <ip>]]
//! pod file: {"ns","id","sockdir","broker": "<path>",
//!            "imports":[{"name","pod","socket"}], "sockets":[{"name","callers":["pod:<id>"]}]}

use pamir_net_spike::*;
use serde_json::Value;
use std::collections::HashMap;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::cell::RefCell;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket, UnixListener, UnixStream};
use tokio::task::JoinHandle;

type Pods = Rc<RefCell<HashMap<String, Value>>>; // key ns/id

const TLV_KIND: u8 = 0xE5;
/// Spike 13: names netshims could give no address, counted.
static NAMES_FULL: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
const PEER_PORT: u16 = 7000;
static ME: std::sync::OnceLock<String> = std::sync::OnceLock::new();
static CONTROL: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// Whether a pod runs on this node.
fn here(pod: &Value) -> bool {
    match (pod["node"].as_str(), ME.get()) { (Some(n), Some(m)) => n == m, _ => true }
}

/// The peer address of a node other than this one.
fn remote(node: Option<&str>) -> Option<String> {
    node.filter(|n| ME.get().is_some_and(|m| m != n)).map(|n| format!("{n}:{PEER_PORT}"))
}

fn peer_opts(fd: i32) {
    let Some(secs) = std::env::var("PEER_TIMEOUT").ok().and_then(|v| v.parse::<i32>().ok()) else { return };
    let set = |level, opt, v: i32| unsafe { libc::setsockopt(fd, level, opt, &v as *const i32 as *const _, 4) };
    set(libc::SOL_SOCKET, libc::SO_KEEPALIVE, 1);
    set(libc::IPPROTO_TCP, libc::TCP_KEEPIDLE, secs.max(1));
    set(libc::IPPROTO_TCP, libc::TCP_KEEPINTVL, (secs / 3).max(1));
    set(libc::IPPROTO_TCP, libc::TCP_KEEPCNT, 3);
    set(libc::IPPROTO_TCP, libc::TCP_USER_TIMEOUT, secs * 1000);
}

async fn peer_dial(addr: &str) -> std::io::Result<TcpStream> {
    let t = tokio::time::timeout(Duration::from_secs(5), TcpStream::connect(addr)).await.map_err(|_| std::io::Error::other("connect timed out"))??;
    t.set_nodelay(true)?;
    peer_opts(t.as_raw_fd());
    Ok(t)
}

/// Connections carried from another machine's relay.
fn serve_peer(l: TcpListener, pods: Pods) -> JoinHandle<()> {
    tokio::task::spawn_local(async move {
        loop {
            let Ok((mut c, peer)) = l.accept().await else { continue };
            let pods = pods.clone();
            tokio::task::spawn_local(async move {
                let from = peer.ip().to_string();
                if let Some(ctl) = CONTROL.get() {
                    if &from != ctl { eprintln!("relay: refused a connection from {from}: a worker takes them only from the control node"); return; }
                }
                let _ = c.set_nodelay(true);
                peer_opts(c.as_raw_fd());
                let Ok(Ok(h)) = tokio::time::timeout(Duration::from_secs(10), read_header(&mut c)).await else { return };
                let s = |t| h.tlv(t).map(|v| String::from_utf8_lossy(v).to_string()).unwrap_or_default();
                let (pod, ns, kind) = (s(TLV_POD), s(TLV_NS), s(TLV_KIND));
                let key = format!("{ns}/{pod}");
                let Some(p) = pods.borrow().get(&key).cloned() else { eprintln!("relay: refused {kind} from {from}: no pod {key}"); return };
                let placed = p["node"].as_str().map(String::from).unwrap_or_else(|| ME.get().cloned().unwrap_or_default());
                if placed != from {
                    eprintln!("relay: refused {kind} for {key} from {from}: it is placed on {placed}");
                    return;
                }
                let (path, out) = if kind == "egress" {
                    let mut out = Header { src: h.src, dst: h.dst, tlvs: vec![(TLV_POD, pod.as_bytes().to_vec()), (TLV_NS, ns.as_bytes().to_vec())] };
                    if let Some(n) = h.tlv(TLV_NAME) { out.tlvs.push((TLV_NAME, n.to_vec())); }
                    (PathBuf::from(p["broker"].as_str().unwrap_or("")), out)
                } else {
                    let (tid, sock) = (s(TLV_TARGET), s(TLV_SOCK));
                    let Some(target) = pods.borrow().get(&format!("{ns}/{tid}")).cloned() else { return };
                    if !here(&target) || !allowed(&target, &sock, &pod) {
                        eprintln!("relay: refused {key} -> {ns}/{tid}:{sock} from {from}");
                        return;
                    }
                    let via_ingress = target["deliver"] == "ingress";
                    let file = if via_ingress { "ingress.sock".to_string() } else { format!("{sock}.sock") };
                    let mut out = Header { src: None, dst: None, tlvs: vec![(TLV_POD, pod.as_bytes().to_vec()), (TLV_NS, ns.as_bytes().to_vec())] };
                    if via_ingress { out.tlvs.push((TLV_SOCK, sock.as_bytes().to_vec())); }
                    (Path::new(target["sockdir"].as_str().unwrap()).join(file), out)
                };
                let Ok(mut b) = connect_nofollow(&path).await else { return };
                if b.write_all(&out.encode()).await.is_err() { return; }
                let _ = join(c, b).await;
            });
        }
    })
}

thread_local! {
    /// The path sockets each pod's netshim reports bound, by pod key.
    static BOUND: RefCell<HashMap<String, std::collections::BTreeSet<String>>> = RefCell::new(HashMap::new());
    /// Pods whose bound sockets changed since the main loop last looked.
    static CHANGED: RefCell<std::collections::BTreeSet<String>> = RefCell::new(std::collections::BTreeSet::new());
    static WAKE: Rc<tokio::sync::Notify> = Rc::new(tokio::sync::Notify::new());
}

/// A declared socket is there to carry to: a port from its pod's start, a
/// path (the default) once netshim reports its file bound.
fn available(target: &Value, sock: &str) -> bool {
    let key = format!("{}/{}", target["ns"].as_str().unwrap_or(""), target["id"].as_str().unwrap_or(""));
    target["sockets"].as_array().into_iter().flatten().any(|s| s["name"] == sock && (s["form"] == "port"
        || BOUND.with(|b| b.borrow().get(&key).map(|set| set.contains(sock)).unwrap_or(false))))
}

/// Connect to a socket file without following a link planted on the way:
/// open it O_PATH|O_NOFOLLOW, check it is a socket, connect via /proc.
async fn connect_nofollow(p: &Path) -> std::io::Result<UnixStream> {
    let c = std::ffi::CString::new(p.as_os_str().as_encoded_bytes()).unwrap();
    let fd = unsafe { libc::open(c.as_ptr(), libc::O_PATH | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let fd = unsafe { OwnedFd::from_raw_fd(fd) };
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    unsafe { libc::fstat(fd.as_raw_fd(), &mut st) };
    if st.st_mode & libc::S_IFMT != libc::S_IFSOCK {
        return Err(std::io::Error::other("not a socket"));
    }
    UnixStream::connect(format!("/proc/self/fd/{}", fd.as_raw_fd())).await
}

fn bind(path: &Path) -> std::io::Result<UnixListener> {
    let _ = std::fs::remove_file(path);
    let l = UnixListener::bind(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o666))?;
    Ok(l)
}

fn serve_egress(pod: Value, pods: Pods) -> std::io::Result<JoinHandle<()>> {
    let l = bind(&Path::new(pod["sockdir"].as_str().unwrap()).join("egress.sock"))?;
    Ok(tokio::task::spawn_local(async move {
        loop {
            let Ok((mut c, _)) = l.accept().await else { continue };
            let pod = pod.clone();
            let _pods = pods.clone();
            tokio::task::spawn_local(async move {
                let Ok(Ok(h)) = tokio::time::timeout(Duration::from_secs(10), read_header(&mut c)).await else { return };
                let mut out = Header { src: h.src, dst: h.dst, tlvs: vec![
                    (TLV_POD, pod["id"].as_str().unwrap().as_bytes().to_vec()),
                    (TLV_NS, pod["ns"].as_str().unwrap().as_bytes().to_vec()),
                ] };
                if let Some(n) = h.tlv(TLV_NAME) {
                    out.tlvs.push((TLV_NAME, n.to_vec()));
                }
                if let Some(addr) = remote(pod["broker_node"].as_str()) {
                    out.tlvs.push((TLV_KIND, b"egress".to_vec()));
                    let Ok(mut t) = peer_dial(&addr).await else { return };
                    if t.write_all(&out.encode()).await.is_err() { return; }
                    let _ = join(c, t).await;
                    return;
                }
                let Ok(mut b) = connect_nofollow(Path::new(pod["broker"].as_str().unwrap())).await else { return };
                if b.write_all(&out.encode()).await.is_err() {
                    return;
                }
                let _ = join(c, b).await;
            });
        }
    }))
}

fn allowed(target: &Value, sock: &str, me: &str) -> bool {
    available(target, sock) && target["sockets"].as_array().into_iter().flatten().any(|s| {
        s["name"] == sock && s["callers"].as_array().into_iter().flatten().any(|c| c.as_str() == Some(&format!("pod:{me}")))
    })
}

/// The pods of `pod`'s namespace an import of every socket named `sock` reaches.
fn targets(pod: &Value, sock: &str, pods: &HashMap<String, Value>) -> Vec<String> {
    let ns = pod["ns"].as_str().unwrap();
    let me = pod["id"].as_str().unwrap();
    let mut v: Vec<String> = pods.values()
        .filter(|t| t["ns"].as_str() == Some(ns) && allowed(t, sock, me))
        .map(|t| t["id"].as_str().unwrap().to_string()).collect();
    v.sort();
    v
}

fn serve_import(pod: Value, imp: Value, pods: Pods) -> std::io::Result<JoinHandle<()>> {
    let name = imp["name"].as_str().unwrap();
    let l = bind(&Path::new(pod["sockdir"].as_str().unwrap()).join(format!("import-{name}.sock")))?;
    Ok(tokio::task::spawn_local(async move {
        loop {
            let Ok((mut c, _)) = l.accept().await else { continue };
            let (pod, imp, pods) = (pod.clone(), imp.clone(), pods.clone());
            tokio::task::spawn_local(async move {
                let ns = pod["ns"].as_str().unwrap();
                let me = pod["id"].as_str().unwrap();
                let sock = imp["socket"].as_str().unwrap();
                // One target: named by the import. Every socket of a name:
                // named by netshim's header, checked the same way.
                let tid = match imp["pod"].as_str() {
                    Some(p) => p.to_string(),
                    None => {
                        let Ok(Ok(h)) = tokio::time::timeout(Duration::from_secs(10), read_header(&mut c)).await else { return };
                        let Some(t) = h.tlv(TLV_TARGET) else { return };
                        String::from_utf8_lossy(t).to_string()
                    }
                };
                let key = format!("{ns}/{tid}");
                let target = pods.borrow().get(&key).cloned();
                let Some(target) = target else { return };
                // A pod on another node: its relay checks availability and
                // the caller list again, and this one only the caller list.
                if let Some(addr) = remote(target["node"].as_str()) {
                    let listed = target["sockets"].as_array().into_iter().flatten().any(|s| s["name"] == sock
                        && s["callers"].as_array().into_iter().flatten().any(|c| c.as_str() == Some(&format!("pod:{me}"))));
                    if !listed { return; }
                    let h = Header { src: None, dst: None, tlvs: vec![(TLV_POD, me.as_bytes().to_vec()), (TLV_NS, ns.as_bytes().to_vec()),
                        (TLV_TARGET, tid.as_bytes().to_vec()), (TLV_SOCK, sock.as_bytes().to_vec()), (TLV_KIND, b"import".to_vec())] };
                    let Ok(mut t) = peer_dial(&addr).await else { return };
                    if t.write_all(&h.encode()).await.is_err() { return; }
                    let _ = join(c, t).await;
                    return;
                }
                if !allowed(&target, sock, me) {
                    eprintln!("relay: {ns}/{me} refused {key}:{sock} (not in its caller list)");
                    return;
                }
                // A pod with netshim is reached through its ingress.sock, naming
                // the socket; a host stand-in by its socket file directly.
                let via_ingress = target["deliver"] == "ingress";
                let file = if via_ingress { "ingress.sock".to_string() } else { format!("{sock}.sock") };
                let Ok(mut b) = connect_nofollow(&Path::new(target["sockdir"].as_str().unwrap()).join(file)).await else { return };
                let mut h = Header { src: None, dst: None, tlvs: vec![(TLV_POD, me.as_bytes().to_vec()), (TLV_NS, ns.as_bytes().to_vec())] };
                if via_ingress { h.tlvs.push((TLV_SOCK, sock.as_bytes().to_vec())); }
                if b.write_all(&h.encode()).await.is_err() {
                    return;
                }
                let _ = join(c, b).await;
            });
        }
    }))
}

/// Connected netshims, by pod key: a sender per connection.
type Controls = Rc<RefCell<HashMap<String, Vec<tokio::sync::mpsc::UnboundedSender<String>>>>>;
type Sets = HashMap<(String, String), std::collections::BTreeSet<String>>;

/// A pod's imports of every socket of a name: (import name, socket).
fn name_imports(pod: &Value) -> Vec<(String, String)> {
    pod["imports"].as_array().into_iter().flatten().filter(|i| i.get("pod").is_none())
        .map(|i| (i["name"].as_str().unwrap().to_string(), i["socket"].as_str().unwrap().to_string())).collect()
}

fn ctrl_mode() -> &'static str {
    static M: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    M.get_or_init(|| std::env::var("CTRL").unwrap_or_else(|_| "retry".into()))
}
fn ts() -> u128 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos() }

/// control.sock (CTRL=retry and a): netshim's dial of the relay.
fn serve_control(key: String, pod: Value, pods: Pods, controls: Controls) -> std::io::Result<JoinHandle<()>> {
    let l = bind(&Path::new(pod["sockdir"].as_str().unwrap()).join("control.sock"))?;
    Ok(tokio::task::spawn_local(async move {
        loop {
            let Ok((c, _)) = l.accept().await else { continue };
            attach_control(key.clone(), pod.clone(), pods.clone(), controls.clone(), c, "accept");
        }
    }))
}

thread_local! {
    /// Pods with a dial of their ingress.sock in flight (CTRL=a and b).
    static DIALING: RefCell<std::collections::HashSet<String>> = RefCell::new(Default::default());
    /// SETTLE=1 (CTRL=a and b): after the relay's start, the pods whose
    /// dial is in flight or whose netshim has not yet reported; importers are
    /// sent their lists only once it is empty or SETTLE_MS (500) has passed,
    /// so a restart does not first send each importer an empty list.
    static SETTLING: RefCell<Option<std::collections::HashSet<String>>> = RefCell::new(None);
}
fn settling() -> bool { SETTLING.with(|s| s.borrow().is_some()) }
fn settled_one(key: &str) {
    let empty = SETTLING.with(|s| { let mut s = s.borrow_mut(); s.as_mut().map(|p| { p.remove(key); p.is_empty() }).unwrap_or(false) });
    if empty { WAKE.with(|w| w.notify_one()); }
}

/// CTRL=a and b: the relay's dial of a pod's ingress.sock, with a header
/// saying "control". Done on its own task: a netshim that is hung or never
/// accepts holds only that task. CTRL=b then writes "netshim ready" into the
/// pod's status file.
fn dial_control(key: String, pod: Value, pods: Pods, controls: Controls, why: &'static str) {
    if DIALING.with(|d| !d.borrow_mut().insert(key.clone())) { return; }
    tokio::task::spawn_local(async move {
        let path = Path::new(pod["sockdir"].as_str().unwrap()).join("ingress.sock");
        let r = async {
            let mut c = connect_nofollow(&path).await?;
            let h = Header { src: None, dst: None, tlvs: vec![(TLV_KIND, b"control".to_vec())] };
            c.write_all(&h.encode()).await?;
            Ok::<UnixStream, std::io::Error>(c)
        }.await;
        DIALING.with(|d| d.borrow_mut().remove(&key));
        match r {
            Ok(c) => {
                // the pod may have gone while the dial was in flight
                if !pods.borrow().contains_key(&key) { return; }
                attach_control(key.clone(), pod.clone(), pods, controls, c, why);
                if ctrl_mode() == "b" { status(&pod, "applied", None, true); }
            }
            Err(e) => { eprintln!("relay: {key}: no control dial ({why}): {e} {}", ts()); settled_one(&key); }
        }
    });
}

/// A control connection from either end: push each import's whole list,
/// then deltas; read netshim's reports of its path sockets.
fn attach_control(key: String, pod: Value, pods: Pods, controls: Controls, c: UnixStream, via: &str) {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    if let Ok(t) = std::env::var("TRIAL") { let _ = tx.send(serde_json::json!({"trial": t}).to_string() + "\n"); }
    if !settling() {
        for (name, sock) in name_imports(&pod) {
            let line = serde_json::json!({"import": name, "pods": targets(&pod, &sock, &pods.borrow())}).to_string() + "\n";
            let _ = tx.send(line);
        }
    }
    controls.borrow_mut().entry(key.clone()).or_default().push(tx);
    eprintln!("relay: ctl {key} up via {via} {}", ts());
    let (r, mut w) = c.into_split();
    tokio::task::spawn_local(async move {
        while let Some(line) = rx.recv().await {
            if w.write_all(line.as_bytes()).await.is_err() {
                break;
            }
        }
    });
    // netshim's reports of its pod's path sockets
    let k = key.clone();
    tokio::task::spawn_local(async move {
        use tokio::io::AsyncBufReadExt;
        let mut lines = tokio::io::BufReader::new(r).lines();
        while let Ok(Some(l)) = lines.next_line().await {
            let Ok(v) = serde_json::from_str::<Value>(&l) else { continue };
            if v["names_full"].is_number() {
                let n = NAMES_FULL.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
                eprintln!("relay: {k}: netshim gave a name no address (names full); {n} so far");
                continue;
            }
            let changed = if let Some(all) = v["bound_all"].as_array() {
                // a new connection's whole set replaces what was reported before
                let set: std::collections::BTreeSet<String> = all.iter().filter_map(|x| x.as_str().map(String::from)).collect();
                if std::env::var("TRIAL").is_ok() || std::env::var("LOGBOUND").is_ok() { eprintln!("relay: bound {k} {:?} {}", set, ts()); }
                let ch = BOUND.with(|b| { let mut b = b.borrow_mut(); let old = b.insert(k.clone(), set.clone()); old.as_ref() != Some(&set) });
                settled_one(&k);
                ch
            } else {
                let (name, on) = match (v["bound"].as_str(), v["unbound"].as_str()) {
                    (Some(n), _) => (n.to_string(), true),
                    (_, Some(n)) => (n.to_string(), false),
                    _ => continue,
                };
                BOUND.with(|b| { let mut b = b.borrow_mut(); let set = b.entry(k.clone()).or_default(); if on { set.insert(name) } else { set.remove(&name) } })
            };
            if changed {
                CHANGED.with(|c| c.borrow_mut().insert(k.clone()));
                WAKE.with(|w| w.notify_one());
            }
        }
        // The connection dropped (netshim restarting, or gone): its
        // last report stands until it connects again and reports again.
        eprintln!("relay: ctl {k} down {}", ts());
    });
}

/// The addition to spike 45: STATUS=<dir> makes the relay write one status
/// file per pod, `<dir>/<ns>-<id>`, written under another name and renamed:
/// the start token from the pod's file, "applied" or "failed" with why, and
/// under CTRL=b whether netshim is ready (its control connection made).
fn status(pod: &Value, state: &str, why: Option<&str>, netshim: bool) {
    let Ok(dir) = std::env::var("STATUS") else { return };
    let name = format!("{}-{}", pod["ns"].as_str().unwrap_or(""), pod["id"].as_str().unwrap_or(""));
    let mut v = serde_json::json!({"start": pod["start"], "state": state});
    if let Some(w) = why { v["why"] = w.into(); }
    if netshim { v["netshim"] = "ready".into(); }
    let tmp = format!("{dir}/.{name}.tmp");
    if std::fs::write(&tmp, v.to_string()).is_ok() { let _ = std::fs::rename(&tmp, format!("{dir}/{name}")); }
}
fn status_gone(key: &str) {
    let Ok(dir) = std::env::var("STATUS") else { return };
    let _ = std::fs::remove_file(format!("{dir}/{}", key.replacen('/', "-", 1)));
}

/// CTRL=b: one inotify instance, apart from the pod files' own, with a watch
/// on each pod's socket directory for ingress.sock renamed into place.
struct IngressWatch { fd: tokio::io::unix::AsyncFd<OwnedFd>, by_wd: HashMap<i32, String>, wd_of: HashMap<String, i32> }
impl IngressWatch {
    fn new() -> IngressWatch {
        let fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
        IngressWatch { fd: tokio::io::unix::AsyncFd::new(unsafe { OwnedFd::from_raw_fd(fd) }).unwrap(), by_wd: HashMap::new(), wd_of: HashMap::new() }
    }
    fn add(&mut self, key: &str, dir: &str) {
        let c = std::ffi::CString::new(dir).unwrap();
        let wd = unsafe { libc::inotify_add_watch(self.fd.as_raw_fd(), c.as_ptr(), libc::IN_MOVED_TO | libc::IN_CREATE) };
        if wd < 0 { eprintln!("relay: {key}: watch {dir}: {}", std::io::Error::last_os_error()); return; }
        self.by_wd.insert(wd, key.to_string());
        self.wd_of.insert(key.to_string(), wd);
    }
    fn remove(&mut self, key: &str) {
        if let Some(wd) = self.wd_of.remove(key) {
            self.by_wd.remove(&wd);
            unsafe { libc::inotify_rm_watch(self.fd.as_raw_fd(), wd) };
        }
    }
    /// The pods whose ingress.sock appeared, each once; None on an overflow.
    fn drain(&self, events: &mut u64) -> Option<std::collections::BTreeSet<String>> {
        let mut out = std::collections::BTreeSet::new();
        let mut over = false;
        let mut buf = [0u8; 65536];
        loop {
            let n = unsafe { libc::read(self.fd.as_raw_fd(), buf.as_mut_ptr() as *mut _, buf.len()) };
            if n <= 0 { break; }
            let mut off = 0usize;
            while off + 16 <= n as usize {
                let wd = i32::from_ne_bytes(buf[off..off + 4].try_into().unwrap());
                let mask = u32::from_ne_bytes(buf[off + 4..off + 8].try_into().unwrap());
                let len = u32::from_ne_bytes(buf[off + 12..off + 16].try_into().unwrap()) as usize;
                *events += 1;
                if mask & libc::IN_Q_OVERFLOW != 0 { over = true; }
                if &buf[off + 16..off + 16 + len.min(12)] == b"ingress.sock" && (len == 12 || buf[off + 16 + 12] == 0) {
                    if let Some(k) = self.by_wd.get(&wd) { out.insert(k.clone()); }
                }
                off += 16 + len;
            }
        }
        if over { None } else { Some(out) }
    }
}

fn send(controls: &Controls, key: &str, line: String) {
    if let Some(txs) = controls.borrow_mut().get_mut(key) {
        txs.retain(|tx| tx.send(line.clone()).is_ok());
    }
}

/// After the whole list, each import's netshims are sent only each pod
/// added or removed. `changed` names the pods whose files changed this wake
/// (None: everything, after a full read).
fn push_deltas(pods: &HashMap<String, Value>, controls: &Controls, last: &mut Sets, changed: Option<&std::collections::BTreeSet<String>>) {
    if settling() { return; }
    let importers: Vec<(String, Value)> = pods.iter().filter(|(_, v)| !name_imports(v).is_empty()).map(|(k, v)| (k.clone(), v.clone())).collect();
    last.retain(|(k, _), _| pods.contains_key(k));
    for (key, pod) in importers {
        let ns = pod["ns"].as_str().unwrap();
        let me = pod["id"].as_str().unwrap();
        for (name, sock) in name_imports(&pod) {
            let fresh = !last.contains_key(&(key.clone(), name.clone()));
            let set = last.entry((key.clone(), name.clone())).or_default();
            match (changed, fresh) {
                (Some(ch), false) => {
                    // Only the changed pods can have joined or left.
                    for k in ch {
                        let id = k.split_once('/').map(|x| x.1).unwrap_or("");
                        let now = pods.get(k).map(|t| t["ns"].as_str() == Some(ns) && allowed(t, &sock, me)).unwrap_or(false);
                        if now && set.insert(id.to_string()) {
                            send(controls, &key, serde_json::json!({"import": name, "add": id}).to_string() + "\n");
                        } else if !now && set.remove(id) {
                            send(controls, &key, serde_json::json!({"import": name, "remove": id}).to_string() + "\n");
                        }
                    }
                }
                _ => {
                    let want: std::collections::BTreeSet<String> = targets(&pod, &sock, pods).into_iter().collect();
                    for id in want.difference(set) {
                        send(controls, &key, serde_json::json!({"import": name, "add": id}).to_string() + "\n");
                    }
                    for id in set.difference(&want) {
                        send(controls, &key, serde_json::json!({"import": name, "remove": id}).to_string() + "\n");
                    }
                    *set = want;
                }
            }
        }
    }
}

/// An inotify watch on the relay's directory, readable when it changes.
fn watch_dir(dir: &Path) -> tokio::io::unix::AsyncFd<OwnedFd> {
    let fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
    let c = std::ffi::CString::new(dir.as_os_str().as_encoded_bytes()).unwrap();
    let mask = libc::IN_CREATE | libc::IN_DELETE | libc::IN_MOVED_TO | libc::IN_MOVED_FROM | libc::IN_CLOSE_WRITE;
    unsafe { libc::inotify_add_watch(fd, c.as_ptr(), mask) };
    tokio::io::unix::AsyncFd::new(unsafe { OwnedFd::from_raw_fd(fd) }).unwrap()
}

fn upstream_resolver() -> String {
    std::fs::read_to_string("/etc/resolv.conf").ok().and_then(|s| {
        s.lines().find_map(|l| l.strip_prefix("nameserver ").map(|x| x.trim().to_string()))
    }).unwrap_or_else(|| "1.1.1.1".into())
}

/// Bind the resolver's sockets inside the floor's namespace from a thread
/// that alone enters it; the sockets keep that namespace afterwards.
fn bind_in_netns(netns: &str, ip: &str) -> (std::net::UdpSocket, std::net::TcpListener) {
    let (netns, ip) = (netns.to_string(), ip.to_string());
    std::thread::spawn(move || {
        let f = std::fs::File::open(&netns).expect("open netns");
        if unsafe { libc::setns(f.as_raw_fd(), libc::CLONE_NEWNET) } != 0 {
            panic!("setns: {}", std::io::Error::last_os_error());
        }
        let u = std::net::UdpSocket::bind(format!("{ip}:53")).expect("bind udp 53");
        let t = std::net::TcpListener::bind(format!("{ip}:53")).expect("bind tcp 53");
        u.set_nonblocking(true).unwrap();
        t.set_nonblocking(true).unwrap();
        (u, t)
    }).join().unwrap()
}

/// Spike 27: the resolver's sockets handed over by systemd (socket
/// activation: LISTEN_PID/LISTEN_FDS, descriptors from 3), told apart by type.
fn listen_fds() -> Option<(std::net::UdpSocket, std::net::TcpListener)> {
    use std::os::fd::FromRawFd;
    let pid: u32 = std::env::var("LISTEN_PID").ok()?.parse().ok()?;
    if pid != std::process::id() { return None; }
    let n: i32 = std::env::var("LISTEN_FDS").ok()?.parse().ok()?;
    let (mut u, mut t) = (None, None);
    for fd in 3..3 + n {
        let mut ty: libc::c_int = 0;
        let mut len = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
        unsafe { libc::getsockopt(fd, libc::SOL_SOCKET, libc::SO_TYPE, &mut ty as *mut _ as *mut _, &mut len) };
        unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
        match ty {
            libc::SOCK_DGRAM => u = Some(unsafe { std::net::UdpSocket::from_raw_fd(fd) }),
            libc::SOCK_STREAM => t = Some(unsafe { std::net::TcpListener::from_raw_fd(fd) }),
            _ => {}
        }
    }
    let (u, t) = (u?, t?);
    u.set_nonblocking(true).ok()?;
    t.set_nonblocking(true).ok()?;
    Some((u, t))
}

fn serve_resolver(netns: &str, ip: &str) {
    let (u, t) = bind_in_netns(netns, ip);
    serve_resolver_on(u, t, &format!("{ip}:53 in {netns}"));
}

fn serve_resolver_on(u: std::net::UdpSocket, t: std::net::TcpListener, label: &str) {
    let up = upstream_resolver();
    eprintln!("relay: resolver on {label} (udp {:?}, tcp {:?}), forwarding to {up}", u.local_addr().ok(), t.local_addr().ok());
    let udp = Rc::new(UdpSocket::from_std(u).unwrap());
    let up1 = up.clone();
    tokio::task::spawn_local(async move {
        let mut buf = vec![0u8; 4096];
        loop {
            let Ok((n, from)) = udp.recv_from(&mut buf).await else { continue };
            let q = buf[..n].to_vec();
            let (udp, up) = (udp.clone(), up1.clone());
            tokio::task::spawn_local(async move {
                let Ok(s) = UdpSocket::bind("0.0.0.0:0").await else { return };
                if s.send_to(&q, format!("{up}:53")).await.is_err() {
                    return;
                }
                let mut r = vec![0u8; 4096];
                if let Ok(Ok(m)) = tokio::time::timeout(Duration::from_secs(3), s.recv(&mut r)).await {
                    let _ = udp.send_to(&r[..m], from).await; // TC bit passes through as is
                }
            });
        }
    });
    let tl = TcpListener::from_std(t).unwrap();
    tokio::task::spawn_local(async move {
        loop {
            let Ok((c, _)) = tl.accept().await else { continue };
            let up = up.clone();
            tokio::task::spawn_local(async move {
                let Ok(u) = TcpStream::connect(format!("{up}:53")).await else { return };
                let _ = tokio::time::timeout(Duration::from_secs(10), async move {
                    let (mut c, mut u) = (c, u);
                    tokio::io::copy_bidirectional(&mut c, &mut u).await
                }).await;
            });
        }
    });
}

/// systemd's notify socket (spike 31b).
fn sd_notify(msg: &str) {
    if let Ok(p) = std::env::var("NOTIFY_SOCKET") {
        let s = std::os::unix::net::UnixDatagram::unbound().unwrap();
        let _ = if let Some(a) = p.strip_prefix('@') {
            use std::os::linux::net::SocketAddrExt;
            s.send_to_addr(msg.as_bytes(), &std::os::unix::net::SocketAddr::from_abstract_name(a.as_bytes()).unwrap())
        } else { s.send_to(msg.as_bytes(), &p) };
    }
}
fn status_line(k: &str) -> String {
    std::fs::read_to_string("/proc/self/status").unwrap_or_default().lines().find(|l| l.starts_with(k)).unwrap_or("").split_whitespace().skip(1).collect::<Vec<_>>().join(" ")
}
/// Spike 31b: MLOCK=1 locks the relay's memory; under WatchdogSec= the
/// notify goes from a task on the relay's one thread (its loop), so a hung
/// loop stops it; SIGUSR1 hangs that thread; GAPLOG=<file> logs the gaps.
fn supervision() {
    let ts = || std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs_f64();
    if std::env::var("MLOCK").is_ok() {
        let r = unsafe { libc::mlockall(libc::MCL_CURRENT | libc::MCL_FUTURE) };
        eprintln!("relay: mlockall: {} (VmLck {}, VmRSS {})", if r == 0 { "ok".to_string() } else { std::io::Error::last_os_error().to_string() }, status_line("VmLck"), status_line("VmRSS"));
        tokio::task::spawn_local(async { loop { tokio::time::sleep(std::time::Duration::from_secs(5)).await; eprintln!("relay: VmLck {}, VmRSS {}", status_line("VmLck"), status_line("VmRSS")); } });
    }
    if let Some(u) = std::env::var("WATCHDOG_USEC").ok().and_then(|v| v.parse::<u64>().ok()) {
        let d = std::time::Duration::from_micros(u / 2);
        let mut f = std::env::var("GAPLOG").ok().map(|p| std::fs::OpenOptions::new().create(true).append(true).open(p).unwrap());
        eprintln!("relay: watchdog: notify every {d:?} from the loop");
        tokio::task::spawn_local(async move {
            let mut last = std::time::Instant::now(); let mut t = tokio::time::interval(d);
            loop { t.tick().await; sd_notify("WATCHDOG=1"); if let Some(f) = &mut f { use std::io::Write; let _ = writeln!(f, "{:.3} {:.1}", ts(), last.elapsed().as_secs_f64() * 1000.0); } last = std::time::Instant::now(); }
        });
    }
    tokio::task::spawn_local(async {
        let mut s = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::user_defined1()).unwrap();
        s.recv().await;
        eprintln!("relay: SIGUSR1: the loop's thread sleeps without yielding");
        loop { std::thread::sleep(std::time::Duration::from_secs(3600)); }
    });
    sd_notify("READY=1");
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let a: Vec<String> = std::env::args().collect();
    let dir = PathBuf::from(&a[1]);
    let local = tokio::task::LocalSet::new();
    local.run_until(async move {
        supervision();
        // Spike 37: FIFOs systemd's store handed back, named "log@<path>".
        if std::env::var("LISTEN_PID").ok().and_then(|p| p.parse::<u32>().ok()) == Some(std::process::id()) {
            let names: Vec<String> = std::env::var("LISTEN_FDNAMES").unwrap_or_default().split(':').map(String::from).collect();
            pamir_net_spike::logs::take_inherited(3, &names);
        }
        if let Some((u, t)) = listen_fds() {
            serve_resolver_on(u, t, "sockets handed over by systemd");
        } else if let Some(i) = a.iter().position(|x| x == "--resolver") {
            serve_resolver(&a[i + 1], &a[i + 2]);
        }
        let pods: Pods = Rc::new(RefCell::new(HashMap::new()));
        if let Some(i) = a.iter().position(|x| x == "--tunnel") {
            ME.set(a[i + 1].clone()).unwrap();
            if let Some(j) = a.iter().position(|x| x == "--control") { CONTROL.set(a[j + 1].clone()).unwrap(); }
            let l = TcpListener::bind((a[i + 1].as_str(), PEER_PORT)).await.expect("bind the tunnel address");
            serve_peer(l, pods.clone());
        }
        let controls: Controls = Rc::new(RefCell::new(HashMap::new()));
        let mut last: Sets = HashMap::new();
        let mut tasks: HashMap<String, (String, Vec<JoinHandle<()>>)> = HashMap::new();
        // file name -> (pod key, raw contents)
        let mut files: HashMap<String, (String, String)> = HashMap::new();
        let watch = watch_dir(&dir);
        let mut iw = if ctrl_mode() == "b" { Some(IngressWatch::new()) } else { None };
        let mut iw_events = 0u64;
        eprintln!("relay: start CTRL={} {}", ctrl_mode(), ts());
        let settle_on = ctrl_mode() != "retry" && std::env::var("SETTLE").is_ok();
        if settle_on { SETTLING.with(|s| *s.borrow_mut() = Some(Default::default())); }
        let settle_until = tokio::time::Instant::now() + Duration::from_millis(std::env::var("SETTLE_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(500));
        let named = std::env::var("READ").map(|v| v == "named").unwrap_or(false);
        let timing = std::env::var("TIMING").is_ok();
        let mut full = true;
        let mut names: Vec<String> = Vec::new();
        let mut bound_changed: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
        loop {
            let t0 = std::time::Instant::now();
            // Read every file (at start, after an overflow, or in READ=all
            // mode on any wake), or only the files the events named.
            let mut changed: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
            let mut nread = 0;
            let load = |f: &str| -> Option<(String, String, Value)> {
                let raw = std::fs::read_to_string(dir.join(f)).ok()?;
                let v: Value = serde_json::from_str(&raw).ok()?;
                Some((format!("{}/{}", v["ns"].as_str().unwrap_or(""), v["id"].as_str().unwrap_or("")), raw, v))
            };
            let mut values: HashMap<String, Value> = HashMap::new();
            if full || !named {
                let mut fresh: HashMap<String, (String, String)> = HashMap::new();
                for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
                    let f = e.file_name().to_string_lossy().to_string();
                    if !f.ends_with(".json") { continue; }
                    nread += 1;
                    if let Some((k, raw, v)) = load(&f) { values.insert(k.clone(), v); fresh.insert(f, (k, raw)); }
                }
                files = fresh;
            } else {
                for f in names.drain(..) {
                    if !f.ends_with(".json") { continue; }
                    nread += 1;
                    if let Some((k, raw, v)) = load(&f) {
                        if let Some((ok, _)) = files.get(&f) { if *ok != k { changed.insert(ok.clone()); } }
                        values.insert(k.clone(), v);
                        files.insert(f, (k, raw));
                    } else if let Some((k, _)) = files.remove(&f) {
                        changed.insert(k);
                    }
                }
            }
            let t_read = t0.elapsed();
            // Bring the pods map and the per-pod tasks in line.
            let by_key: HashMap<&String, &String> = files.values().map(|(k, raw)| (k, raw)).collect();
            if full || !named {
                let mut m = HashMap::new();
                for (k, v) in values.drain() { m.insert(k, v); }
                *pods.borrow_mut() = m;
            } else {
                let mut pm = pods.borrow_mut();
                for k in changed.iter() { if !by_key.contains_key(k) { pm.remove(k); } }
                for (k, v) in values.drain() { changed.insert(k.clone()); pm.insert(k, v); }
            }
            let keys: Vec<String> = if full || !named { tasks.keys().cloned().chain(by_key.keys().map(|k| (*k).clone())).collect() } else { changed.iter().cloned().collect() };
            for k in keys {
                let want = by_key.get(&k).map(|r| (*r).clone());
                let have = tasks.get(&k).map(|(raw, _)| raw.clone());
                if want == have { continue; }
                if let Some((old_raw, hs)) = tasks.remove(&k) {
                    // Spike 37: stop copying only the FIFOs the pod no longer names.
                    let old: Vec<String> = serde_json::from_str::<Value>(&old_raw).map(|v| pamir_net_spike::logs::of_pod(&v).into_iter().map(|l| l.1).collect()).unwrap_or_default();
                    let new: Vec<String> = want.as_ref().and_then(|w| serde_json::from_str::<Value>(w).ok()).map(|v| pamir_net_spike::logs::of_pod(&v).into_iter().map(|l| l.1).collect()).unwrap_or_default();
                    pamir_net_spike::logs::stop(&old.into_iter().filter(|f| !new.contains(f)).collect::<Vec<_>>());
                    hs.iter().for_each(|h| h.abort());
                    controls.borrow_mut().remove(&k);
                    if let Some(w) = iw.as_mut() { w.remove(&k); }
                    if want.is_none() { status_gone(&k); }
                    last.retain(|(pk, _), _| pk != &k);
                    if !timing { eprintln!("relay: dropped {k}"); }
                }
                let Some(raw) = want else { continue };
                let v = pods.borrow().get(&k).cloned().unwrap();
                if !here(&v) { tasks.insert(k.clone(), (raw, Vec::new())); continue; }
                let mut hs = Vec::new();
                let applied = (|| -> Result<(), String> {
                    let sd = v["sockdir"].as_str().unwrap_or("");
                    hs.push(serve_egress(v.clone(), pods.clone()).map_err(|e| format!("bind {sd}/egress.sock: {e}"))?);
                    for imp in v["imports"].as_array().into_iter().flatten() {
                        hs.push(serve_import(v.clone(), imp.clone(), pods.clone()).map_err(|e| format!("bind {sd}/import-{}.sock: {e}", imp["name"].as_str().unwrap_or("")))?);
                    }
                    if ctrl_mode() != "b" {
                        hs.push(serve_control(k.clone(), v.clone(), pods.clone(), controls.clone()).map_err(|e| format!("bind {sd}/control.sock: {e}"))?);
                    }
                    Ok(())
                })();
                if let Err(why) = applied {
                    eprintln!("relay: {k}: cannot apply: {why}");
                    hs.iter().for_each(|h| h.abort());
                    status(&v, "failed", Some(&why), false);
                    tasks.insert(k.clone(), (raw, Vec::new()));
                    continue;
                }
                for (name, fifo, dir, cap) in pamir_net_spike::logs::of_pod(&v) { pamir_net_spike::logs::start(&name, &fifo, &dir, cap); }
                // CTRL=b: the watch goes on before the look, so a netshim
                // renaming ingress.sock in between is seen by one or the other.
                // Spike 45's negative control: ORDER=look-first looks for
                // ingress.sock, waits RACE_DELAY_US, then adds the watch.
                let look_first = std::env::var("ORDER").map(|v| v == "look-first").unwrap_or(false);
                let there = look_first && Path::new(v["sockdir"].as_str().unwrap_or("")).join("ingress.sock").exists();
                if look_first {
                    let us: u64 = std::env::var("RACE_DELAY_US").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
                    std::thread::sleep(Duration::from_micros(us));
                }
                if let Some(w) = iw.as_mut() { w.add(&k, v["sockdir"].as_str().unwrap_or("")); }
                status(&v, "applied", None, false);
                if ctrl_mode() != "retry" && (!look_first || there) {
                    SETTLING.with(|st| if let Some(p) = st.borrow_mut().as_mut() { p.insert(k.clone()); });
                    dial_control(k.clone(), v.clone(), pods.clone(), controls.clone(), "take");
                }
                if !timing { eprintln!("relay: took {k}"); }
                tasks.insert(k.clone(), (raw, hs));
            }
            let t_apply = t0.elapsed();
            changed.extend(std::mem::take(&mut bound_changed));
            let done = settling() && (SETTLING.with(|s| s.borrow().as_ref().unwrap().is_empty()) || tokio::time::Instant::now() >= settle_until);
            if done {
                let left = SETTLING.with(|s| s.borrow_mut().take().map(|p| p.len()).unwrap_or(0));
                // each connected importer gets its whole list, as on a connect
                for (key, pod) in pods.borrow().iter() {
                    for (name, sock) in name_imports(pod) {
                        let want = targets(pod, &sock, &pods.borrow());
                        send(&controls, key, serde_json::json!({"import": name, "pods": want}).to_string() + "\n");
                        last.insert((key.clone(), name.clone()), want.into_iter().collect());
                    }
                }
                eprintln!("relay: settled ({left} pods unheard) {}", ts());
            }
            push_deltas(&pods.borrow(), &controls, &mut last, if full || !named || done { None } else { Some(&changed) });
            if timing {
                eprintln!("wake: {} files read, read {} us, apply {} us, push {} us, total {} us{}", nread, t_read.as_micros(), (t_apply - t_read).as_micros(),
                    (t0.elapsed() - t_apply).as_micros(), t0.elapsed().as_micros(), if full { " (full)" } else { "" });
            }
            full = false;
            // Sleep until the directory changes (collect the names it reports)
            // or a netshim reports a path socket bound or gone.
            let wake = WAKE.with(|w| w.clone());
            let r = tokio::select! {
                r = watch.readable() => Some(r),
                _ = wake.notified() => None,
                _ = tokio::time::sleep_until(settle_until), if settling() => None,
                g = async { iw.as_ref().unwrap().fd.readable().await }, if iw.is_some() => {
                    let t1 = std::time::Instant::now();
                    let mut g = g.unwrap();
                    let w = iw.as_ref().unwrap();
                    let before = iw_events;
                    let got = w.drain(&mut iw_events);
                    g.clear_ready();
                    // an overflow: every pod with no control connection is looked at
                    let keys: Vec<String> = match got {
                        Some(ks) => ks.into_iter().collect(),
                        None => { eprintln!("relay: ingress watch overflowed {}", ts()); pods.borrow().keys().filter(|k| !controls.borrow().get(*k).is_some_and(|v| v.iter().any(|t| !t.is_closed()))).cloned().collect() }
                    };
                    for k in &keys {
                        let Some(v) = pods.borrow().get(k).cloned() else { continue };
                        if !tasks.get(k).is_some_and(|(_, hs)| !hs.is_empty()) { continue; }
                        dial_control(k.clone(), v, pods.clone(), controls.clone(), "watch");
                    }
                    if timing { eprintln!("iwake: {} events, {} dials, {} us", iw_events - before, keys.len(), t1.elapsed().as_micros()); }
                    continue;
                }
            };
            let from_netshim: std::collections::BTreeSet<String> = CHANGED.with(|c| std::mem::take(&mut *c.borrow_mut()));
            if r.is_none() {
                bound_changed = from_netshim;
                continue;
            }
            bound_changed = from_netshim;
            if let Some(Ok(mut g)) = r {
                let mut buf = [0u8; 65536];
                loop {
                    let n = unsafe { libc::read(watch.as_raw_fd(), buf.as_mut_ptr() as *mut _, buf.len()) };
                    if n <= 0 { break; }
                    let mut off = 0usize;
                    while off + 16 <= n as usize {
                        let mask = u32::from_ne_bytes(buf[off + 4..off + 8].try_into().unwrap());
                        let len = u32::from_ne_bytes(buf[off + 12..off + 16].try_into().unwrap()) as usize;
                        if mask & libc::IN_Q_OVERFLOW != 0 { full = true; }
                        let name = String::from_utf8_lossy(&buf[off + 16..off + 16 + len]).trim_end_matches('\0').to_string();
                        if !name.is_empty() { names.push(name); }
                        off += 16 + len;
                    }
                }
                g.clear_ready();
            }
            if full { names.clear(); }
            names.sort(); names.dedup();
        }
    }).await;
}

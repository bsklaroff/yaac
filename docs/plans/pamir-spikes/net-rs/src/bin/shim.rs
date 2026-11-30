//! Spike 2's shim: runs in a gVisor pod, takes every TCP connection the
//! pod's other containers make (iptables REDIRECT in the sandbox's
//! netstack), and hands each to the relay through `egress.sock` with a
//! PROXY v2 header naming the destination and the name the pod looked up.
//! DNS: every A query gets an address of its own from 240.0.0.0/8, kept in
//! a file (append-only, the last line for an address wins, rewritten when it
//! holds twice the names) so a restarted shim gives no address to a second
//! name. At most NAMES_CAP names (1,000,000); at the cap the least recently
//! used name with no connection open and nothing looked up or dialed for
//! NAMES_IDLE seconds (3600) gives up its address; with none, the query gets
//! no answer, which netshim logs and reports to the relay. A restarted
//! netshim counts every name it reads back as used at its start.
//!
//! Imports of every socket of a name: netshim holds a connection to the
//! relay's `control.sock` and, for each target list the relay pushes, keeps
//! one socket file per pod at `<pod-dir>/<name>/<pod>.sock`, binding new ones
//! and removing the gone; a connection to one goes to the relay's
//! `import-<name>.sock` with a header naming that pod.
//!
//! Path sockets (`--path-socket NAME`, repeatable): netshim scans <pod-dir>
//! for NAME.sock at start and watches it (inotify); it tells the relay over
//! the control connection `{"bound":NAME}` when the file appears (a socket)
//! and `{"unbound":NAME}` when it goes, and sends its whole bound set again
//! on every (re)connect. It serves `ingress.sock` in its relay directory: a
//! connection there opens with the relay's header naming the socket
//! (TLV_SOCK); netshim connects to <pod-dir>/NAME.sock and passes the
//! relay's stamp on in front of the bytes.
//!
//! usage: shim [--no-setup] [--egress P] [--names P] [--pod-dir D] [--path-socket NAME]...

use pamir_net_spike::*;
use std::collections::HashMap;
use std::io::Write;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::os::fd::AsRawFd;
use std::sync::{Arc, Mutex};
use tokio::net::{TcpListener, UdpSocket, UnixListener, UnixStream};

struct Entry {
    name: String,
    used: u64,
    open: u32,
}

struct Names {
    by_ip: HashMap<u32, Entry>,
    by_name: HashMap<String, u32>,
    /// (last used, address), oldest first.
    lru: std::collections::BTreeSet<(u64, u32)>,
    next: u32,
    cap: usize,
    idle: u64,
    lines: usize,
    file: String,
    full: u64,
    report: Option<tokio::sync::mpsc::UnboundedSender<String>>,
}

const FIRST: u32 = 0xF000_0001; // 240.0.0.1
const LAST: u32 = 0xF0FF_FFFE; // 240.255.255.254

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64
}

impl Names {
    fn load(file: &str) -> Names {
        let env = |k: &str, d: u64| std::env::var(k).ok().and_then(|v| v.parse().ok()).unwrap_or(d);
        let mut n = Names { by_ip: HashMap::new(), by_name: HashMap::new(), lru: Default::default(), next: FIRST,
            cap: env("NAMES_CAP", 1_000_000) as usize, idle: env("NAMES_IDLE", 3600) * 1000, lines: 0, file: file.into(), full: 0, report: None };
        let t0 = std::time::Instant::now();
        let now = now_ms();
        if let Ok(s) = std::fs::read_to_string(file) {
            for l in s.lines() {
                n.lines += 1;
                let Some((ip, name)) = l.split_once(' ') else { continue };
                let Ok(ip) = ip.parse::<Ipv4Addr>() else { continue };
                let ip = u32::from(ip);
                if let Some(old) = n.by_ip.remove(&ip) { n.by_name.remove(&old.name); }
                if let Some(oldip) = n.by_name.insert(name.into(), ip) { if oldip != ip { n.by_ip.remove(&oldip); } }
                n.by_ip.insert(ip, Entry { name: name.into(), used: now, open: 0 });
                n.next = n.next.max(ip + 1);
            }
            for ip in n.by_ip.keys() { n.lru.insert((now, *ip)); }
        }
        eprintln!("netshim: read back {} names ({} lines) in {:?}", n.by_ip.len(), n.lines, t0.elapsed());
        n
    }
    fn touch(&mut self, ip: u32) {
        if let Some(e) = self.by_ip.get_mut(&ip) {
            let now = now_ms();
            self.lru.remove(&(e.used, ip));
            e.used = now;
            self.lru.insert((now, ip));
        }
    }
    /// The address a name has, or a new one; None when none can be given.
    fn addr(&mut self, name: &str) -> Option<Ipv4Addr> {
        if let Some(ip) = self.by_name.get(name).copied() {
            self.touch(ip);
            return Some(Ipv4Addr::from(ip));
        }
        let ip = if self.by_ip.len() < self.cap && self.next <= LAST {
            self.next += 1;
            self.next - 1
        } else {
            // the least recently used name idle long enough with no connection open
            let cutoff = now_ms().saturating_sub(self.idle);
            let pick = self.lru.iter().take_while(|(used, _)| *used <= cutoff)
                .find(|(_, ip)| self.by_ip.get(ip).map(|e| e.open == 0).unwrap_or(false)).copied();
            let Some((used, ip)) = pick else {
                self.full += 1;
                eprintln!("netshim: {} names, none idle: no answer for {name}", self.by_ip.len());
                if let Some(r) = &self.report { let _ = r.send("{\"names_full\":1}\n".to_string()); }
                return None;
            };
            self.lru.remove(&(used, ip));
            if let Some(old) = self.by_ip.remove(&ip) { self.by_name.remove(&old.name); }
            ip
        };
        let addr = Ipv4Addr::from(ip);
        let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&self.file).ok()?;
        writeln!(f, "{addr} {name}").ok()?;
        self.lines += 1;
        let now = now_ms();
        self.by_ip.insert(ip, Entry { name: name.into(), used: now, open: 0 });
        self.by_name.insert(name.into(), ip);
        self.lru.insert((now, ip));
        if self.lines > 2 * self.cap.max(1) { self.compact(); }
        Some(addr)
    }
    /// Rewrite the file with one line per name.
    fn compact(&mut self) {
        let tmp = format!("{}.tmp", self.file);
        let Ok(f) = std::fs::File::create(&tmp) else { return };
        let mut w = std::io::BufWriter::new(f);
        for (ip, e) in &self.by_ip { let _ = writeln!(w, "{} {}", Ipv4Addr::from(*ip), e.name); }
        if w.flush().is_ok() && std::fs::rename(&tmp, &self.file).is_ok() { self.lines = self.by_ip.len(); }
    }
    /// A connection to `ip` opened (+1) or closed (-1); returns its name.
    fn conn(&mut self, ip: u32, open: bool) -> Option<String> {
        if open { self.touch(ip); }
        let e = self.by_ip.get_mut(&ip)?;
        if open { e.open += 1 } else { e.open = e.open.saturating_sub(1) }
        Some(e.name.clone())
    }
}

fn arg(name: &str, def: &str) -> String {
    let a: Vec<String> = std::env::args().collect();
    a.iter().position(|x| x == name).and_then(|i| a.get(i + 1).cloned()).unwrap_or_else(|| def.into())
}

/// The default route through loopback, made over netlink in this process
/// (spike 28): with `src` 127.0.0.1 when the stack takes it (the kernel
/// under runc), without where it does not (gVisor). True on success.
fn route_netlink(prefsrc: bool) -> bool {
    unsafe {
        let fd = libc::socket(libc::AF_NETLINK, libc::SOCK_RAW | libc::SOCK_CLOEXEC, libc::NETLINK_ROUTE);
        if fd < 0 { return false; }
        let mut m: Vec<u8> = vec![0; 16]; // nlmsghdr, filled below
        // rtmsg: family, dst_len, src_len, tos, table, protocol, scope, type, flags(u32)
        m.extend_from_slice(&[libc::AF_INET as u8, 0, 0, 0, libc::RT_TABLE_MAIN, libc::RTPROT_BOOT, libc::RT_SCOPE_LINK, libc::RTN_UNICAST]);
        m.extend_from_slice(&0u32.to_ne_bytes());
        let attr = |m: &mut Vec<u8>, t: u16, v: &[u8]| { m.extend_from_slice(&((4 + v.len()) as u16).to_ne_bytes()); m.extend_from_slice(&t.to_ne_bytes()); m.extend_from_slice(v); };
        attr(&mut m, libc::RTA_OIF, &1u32.to_ne_bytes()); // lo
        if prefsrc { attr(&mut m, libc::RTA_PREFSRC, &[127, 0, 0, 1]); }
        let len = m.len() as u32;
        m[0..4].copy_from_slice(&len.to_ne_bytes());
        m[4..6].copy_from_slice(&libc::RTM_NEWROUTE.to_ne_bytes());
        let flags = (libc::NLM_F_REQUEST | libc::NLM_F_ACK | libc::NLM_F_CREATE | libc::NLM_F_REPLACE) as u16;
        m[6..8].copy_from_slice(&flags.to_ne_bytes());
        m[8..12].copy_from_slice(&1u32.to_ne_bytes());
        if libc::send(fd, m.as_ptr() as *const _, m.len(), 0) < 0 { libc::close(fd); return false; }
        let mut buf = [0u8; 1024];
        let n = libc::recv(fd, buf.as_mut_ptr() as *mut _, buf.len(), 0);
        libc::close(fd);
        // NLMSG_ERROR with error 0 is the ack
        n >= 20 && u16::from_ne_bytes([buf[4], buf[5]]) == libc::NLMSG_ERROR as u16 && i32::from_ne_bytes(buf[16..20].try_into().unwrap()) == 0
    }
}

/// Spike 28's quicker setup: the route over netlink, both NAT rules in one
/// iptables-legacy-restore (one process where setup() runs five).
fn setup_fast() {
    if !route_netlink(true) && !route_netlink(false) {
        eprintln!("shim: setup failed: netlink route");
        std::process::exit(1);
    }
    let rules = "*nat\n:PREROUTING ACCEPT [0:0]\n:INPUT ACCEPT [0:0]\n:OUTPUT ACCEPT [0:0]\n:POSTROUTING ACCEPT [0:0]\n-A OUTPUT -p tcp ! -d 127.0.0.0/8 -j REDIRECT --to-ports 10301\n-A OUTPUT -p udp ! -d 127.0.0.0/8 --dport 53 -j REDIRECT --to-ports 10302\nCOMMIT\n";
    let mut c = std::process::Command::new("iptables-legacy-restore").stdin(std::process::Stdio::piped()).spawn().unwrap_or_else(|e| { eprintln!("shim: setup failed: {e}"); std::process::exit(1) });
    let _ = std::io::Write::write_all(c.stdin.as_mut().unwrap(), rules.as_bytes());
    drop(c.stdin.take());
    if !matches!(c.wait(), Ok(s) if s.success()) {
        eprintln!("shim: setup failed: iptables-legacy-restore");
        std::process::exit(1);
    }
}

fn setup() {
    // src: without it a runc pod's connections leave from 0.0.0.0 (lo's
    // 127.0.0.1 is host scope, the route link scope) and get no replies.
    // gVisor's netstack refuses a route's src, and picks 127.0.0.1 itself.
    let route = |extra: &[&str]| std::process::Command::new("ip").args(["route", "replace", "0.0.0.0/0", "dev", "lo"]).args(extra)
        .stderr(std::process::Stdio::null()).status().map(|s| s.success()).unwrap_or(false);
    if !route(&["src", "127.0.0.1"]) && !route(&[]) {
        eprintln!("shim: setup failed: ip route replace 0.0.0.0/0 dev lo");
        std::process::exit(1);
    }
    for c in [
        "iptables-legacy -t nat -F OUTPUT",
        "iptables-legacy -t nat -A OUTPUT -p tcp ! -d 127.0.0.0/8 -j REDIRECT --to-ports 10301",
        "iptables-legacy -t nat -A OUTPUT -p udp ! -d 127.0.0.0/8 --dport 53 -j REDIRECT --to-ports 10302",
    ] {
        let v: Vec<&str> = c.split(' ').collect();
        let st = std::process::Command::new(v[0]).args(&v[1..]).status();
        if !matches!(st, Ok(s) if s.success()) {
            eprintln!("shim: setup failed: {c}");
            std::process::exit(1);
        }
    }
}

fn orig_dst(fd: i32) -> Option<SocketAddrV4> {
    let mut sa: libc::sockaddr_in = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t;
    let r = unsafe { libc::getsockopt(fd, libc::SOL_IP, 80, &mut sa as *mut _ as *mut _, &mut len) };
    if r != 0 {
        return None;
    }
    Some(SocketAddrV4::new(Ipv4Addr::from(u32::from_be(sa.sin_addr.s_addr)), u16::from_be(sa.sin_port)))
}

fn qname(q: &[u8]) -> Option<(String, usize)> {
    let mut i = 12;
    let mut labels = Vec::new();
    while i < q.len() {
        let l = q[i] as usize;
        if l == 0 {
            return Some((labels.join(".").to_ascii_lowercase(), i + 1));
        }
        if l > 63 || i + 1 + l > q.len() {
            return None;
        }
        labels.push(String::from_utf8_lossy(&q[i + 1..i + 1 + l]).to_string());
        i += 1 + l;
    }
    None
}

fn answer(q: &[u8], names: &Mutex<Names>) -> Option<Vec<u8>> {
    if q.len() < 12 {
        return None;
    }
    let (name, end) = qname(q)?;
    if end + 4 > q.len() {
        return None;
    }
    let qtype = u16::from_be_bytes([q[end], q[end + 1]]);
    let mut r = q[..end + 4].to_vec();
    r[2] = 0x81 | (q[2] & 0x01);
    r[3] = 0x80;
    r[4..12].copy_from_slice(&[0, 1, 0, 0, 0, 0, 0, 0]);
    if qtype == 1 {
        if let Some(ip) = names.lock().unwrap().addr(&name) {
            r[7] = 1;
            r.extend_from_slice(&[0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0x0e, 0x10, 0, 4]);
            r.extend_from_slice(&ip.octets());
        }
    }
    Some(r)
}

type Bound = HashMap<String, HashMap<String, tokio::task::JoinHandle<()>>>;

/// Make `<pod_dir>/<name>/` hold one socket file per pod in `want`.
fn reconcile(name: &str, want: &[String], relay_dir: &str, pod_dir: &str, bound: &mut Bound) {
    let dir = format!("{pod_dir}/{name}");
    let _ = std::fs::create_dir_all(&dir);
    let relay = format!("{relay_dir}/import-{name}.sock");
    let have = bound.entry(name.to_string()).or_default();
    have.retain(|pod, h| {
        let keep = want.contains(pod);
        if !keep {
            h.abort();
            let _ = std::fs::remove_file(format!("{dir}/{pod}.sock"));
            eprintln!("netshim: {name}: removed {pod}");
        }
        keep
    });
    for pod in want {
        if have.contains_key(pod) || pod.contains('/') || pod.is_empty() {
            continue;
        }
        // Bound and listening under a name no watcher wants, then renamed
        // into place, so an importer that connects the instant the file
        // appears never meets a socket that is not yet listening.
        let path = format!("{dir}/{pod}.sock");
        let tmp = format!("{dir}/.{pod}.sock.tmp");
        let _ = std::fs::remove_file(&tmp);
        let Ok(l) = UnixListener::bind(&tmp) else { continue };
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o666));
        if std::fs::rename(&tmp, &path).is_err() { continue; }
        eprintln!("netshim: {name}: bound {pod}");
        let (relay, target) = (relay.clone(), pod.clone());
        have.insert(pod.clone(), tokio::spawn(async move {
            loop {
                let Ok((c, _)) = l.accept().await else { continue };
                let (relay, target) = (relay.clone(), target.clone());
                tokio::spawn(async move {
                    let Ok(mut up) = UnixStream::connect(&relay).await else { return };
                    let h = Header { src: None, dst: None, tlvs: vec![(TLV_TARGET, target.into_bytes())] };
                    if write_all(&mut up, &h.encode()).await.is_err() {
                        return;
                    }
                    let _ = join(c, up).await;
                });
            }
        }));
    }
}

type BoundSet = std::sync::Arc<Mutex<std::collections::BTreeSet<String>>>;

/// Spike 45: how the control connection is made. CTRL=retry (today):
/// netshim dials control.sock and redials with backoff. CTRL=a: netshim
/// dials control.sock once, after ingress.sock is in place, and the relay
/// dials ingress.sock once; neither retries. CTRL=b: only the relay dials,
/// through ingress.sock.
fn ctrl_mode() -> &'static str {
    static M: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    M.get_or_init(|| std::env::var("CTRL").unwrap_or_else(|_| "retry".into()))
}
const TLV_KIND: u8 = 0xE5;
fn ts() -> u128 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos() }

/// A control connection handed to the pod's control task, and where it came from.
type Conn = (UnixStream, &'static str);

/// The pod's one control task: it owns the import files and the pod's bound
/// set, holds one control connection at a time (a newer one, from either
/// end's dial, replaces it), applies each target list the relay pushes, and
/// sends the relay the bound set on each connection, then each change.
/// Under CTRL=retry it redials control.sock with backoff while it has none;
/// under a and b it waits for the next connection with no timer.
async fn control(relay_dir: String, pod_dir: String, bound_set: BoundSet, mut changes: tokio::sync::mpsc::UnboundedReceiver<String>,
                 mut conns: tokio::sync::mpsc::UnboundedReceiver<Conn>, label: String) {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
    let mut bound: Bound = HashMap::new();
    let retry = ctrl_mode() == "retry";
    let mut backoff = std::time::Duration::from_millis(200);
    let mut n = 0u64;
    let mut cur: Option<(tokio::io::Lines<tokio::io::BufReader<tokio::net::unix::OwnedReadHalf>>, tokio::net::unix::OwnedWriteHalf)> = None;
    if retry {
        if let Ok(s) = UnixStream::connect(format!("{relay_dir}/control.sock")).await { cur = take(s, "dial", &bound_set, &mut n, &label).await; }
    }
    loop {
        // Under CTRL=retry, a disconnected netshim's only wake-up is this sleep.
        let redial = retry && cur.is_none();
        tokio::select! {
            c = conns.recv() => {
                let Some((s, from)) = c else { return };
                if cur.is_some() { eprintln!("netshim{label}: control: a newer connection ({from}) replaces the one held {}", ts()); }
                cur = take(s, from, &bound_set, &mut n, &label).await;
            }
            l = async { cur.as_mut().unwrap().0.next_line().await }, if cur.is_some() => {
                match l {
                    Ok(Some(l)) => {
                        let Ok(v) = serde_json::from_str::<serde_json::Value>(&l) else { continue };
                        if let Some(t) = v["trial"].as_str() { eprintln!("netshim{label}: control: trial {t} {}", ts()); continue; }
                        let Some(name) = v["import"].as_str() else { continue };
                        let mut want: Vec<String> = bound.get(name).map(|m| m.keys().cloned().collect()).unwrap_or_default();
                        if let Some(all) = v["pods"].as_array() {
                            want = all.iter().filter_map(|p| p.as_str().map(String::from)).collect();
                        } else if let Some(p) = v["add"].as_str() {
                            want.push(p.to_string());
                        } else if let Some(p) = v["remove"].as_str() {
                            want.retain(|x| x != p);
                        }
                        reconcile(name, &want, &relay_dir, &pod_dir, &mut bound);
                    }
                    _ => { eprintln!("netshim{label}: control connection lost {}", ts()); cur = None; backoff = std::time::Duration::from_millis(200); }
                }
            }
            c = changes.recv() => {
                let Some(line) = c else { return };
                if let Some((_, w)) = cur.as_mut() {
                    if w.write_all(line.as_bytes()).await.is_err() { eprintln!("netshim{label}: control connection lost {}", ts()); cur = None; }
                }
                // with none held, the bound set is sent whole on the next connection
            }
            _ = tokio::time::sleep(backoff), if redial => {
                if let Ok(s) = UnixStream::connect(format!("{relay_dir}/control.sock")).await {
                    backoff = std::time::Duration::from_millis(200);
                    cur = take(s, "dial", &bound_set, &mut n, &label).await;
                } else {
                    backoff = (backoff * 2).min(std::time::Duration::from_secs(5));
                }
            }
        }
    }
}

/// A new control connection: send the whole bound set on it first.
async fn take(s: UnixStream, from: &str, bound_set: &BoundSet, n: &mut u64, label: &str)
    -> Option<(tokio::io::Lines<tokio::io::BufReader<tokio::net::unix::OwnedReadHalf>>, tokio::net::unix::OwnedWriteHalf)> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
    let (r, mut w) = s.into_split();
    let all: Vec<String> = bound_set.lock().unwrap().iter().cloned().collect();
    let line = serde_json::json!({"bound_all": all}).to_string() + "\n";
    if w.write_all(line.as_bytes()).await.is_err() { return None; }
    *n += 1;
    eprintln!("netshim{label}: control up via {from} (#{n}) {}", ts());
    Some((tokio::io::BufReader::new(r).lines(), w))
}

/// CTRL=a: netshim's one dial of control.sock, made once ingress.sock is in place.
async fn dial_once(relay_dir: String, tx: tokio::sync::mpsc::UnboundedSender<Conn>, label: String) {
    match UnixStream::connect(format!("{relay_dir}/control.sock")).await {
        Ok(s) => { let _ = tx.send((s, "dial")); }
        Err(e) => eprintln!("netshim{label}: control.sock not there ({e}); the relay will dial {}", ts()),
    }
}

fn is_socket(p: &str) -> bool {
    use std::os::unix::fs::FileTypeExt;
    std::fs::symlink_metadata(p).map(|m| m.file_type().is_socket()).unwrap_or(false)
}

/// Watch <pod_dir> for the declared path sockets; keep `bound_set` and send
/// each change to the control task.
async fn watch_paths(pod_dir: String, names: Vec<String>, bound_set: BoundSet, tx: tokio::sync::mpsc::UnboundedSender<String>) {
    let _ = std::fs::create_dir_all(&pod_dir);
    let fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
    let c = std::ffi::CString::new(pod_dir.clone()).unwrap();
    unsafe { libc::inotify_add_watch(fd, c.as_ptr(), libc::IN_CREATE | libc::IN_DELETE | libc::IN_MOVED_TO | libc::IN_MOVED_FROM) };
    let afd = tokio::io::unix::AsyncFd::new(unsafe { <std::os::fd::OwnedFd as std::os::fd::FromRawFd>::from_raw_fd(fd) }).unwrap();
    let mut set = |name: &str, on: bool| {
        let mut b = bound_set.lock().unwrap();
        let changed = if on { b.insert(name.to_string()) } else { b.remove(name) };
        if changed {
            let line = if on { format!("{{\"bound\":\"{name}\"}}\n") } else { format!("{{\"unbound\":\"{name}\"}}\n") };
            let _ = tx.send(line);
            eprintln!("netshim: path socket {name} {}", if on { "bound" } else { "gone" });
        }
    };
    // what is already there (a restarted netshim in a running pod)
    for n in &names {
        if is_socket(&format!("{pod_dir}/{n}.sock")) { set(n, true); }
    }
    let mut buf = [0u8; 8192];
    loop {
        let Ok(mut g) = afd.readable().await else { return };
        loop {
            let n = unsafe { libc::read(afd.get_ref().as_raw_fd(), buf.as_mut_ptr() as *mut _, buf.len()) };
            if n <= 0 { break; }
            let mut off = 0usize;
            while off + 16 <= n as usize {
                let mask = u32::from_ne_bytes(buf[off + 4..off + 8].try_into().unwrap());
                let len = u32::from_ne_bytes(buf[off + 12..off + 16].try_into().unwrap()) as usize;
                let file = String::from_utf8_lossy(&buf[off + 16..off + 16 + len]).trim_end_matches('\0').to_string();
                off += 16 + len;
                let Some(name) = file.strip_suffix(".sock") else { continue };
                if !names.iter().any(|x| x == name) { continue; }
                if mask & (libc::IN_CREATE | libc::IN_MOVED_TO) != 0 {
                    if is_socket(&format!("{pod_dir}/{file}")) { set(name, true); }
                } else if mask & (libc::IN_DELETE | libc::IN_MOVED_FROM) != 0 {
                    set(name, false);
                }
            }
        }
        g.clear_ready();
    }
}

/// Spike 31: an import of one named target (`--import NAME`): netshim binds
/// `<pod-dir>/NAME.sock` (renamed into place) and carries each connection to
/// the relay's `import-NAME.sock`, which stamps it and connects the target.
async fn import_one(name: String, relay_dir: String, pod_dir: String) {
    let tmp = format!("{pod_dir}/.{name}.sock.tmp");
    let path = format!("{pod_dir}/{name}.sock");
    let _ = std::fs::remove_file(&tmp);
    let Ok(l) = UnixListener::bind(&tmp) else { eprintln!("netshim: cannot bind {tmp}"); return };
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o666));
    let _ = std::fs::rename(&tmp, &path);
    let relay = format!("{relay_dir}/import-{name}.sock");
    loop {
        let Ok((c, _)) = l.accept().await else { continue };
        let relay = relay.clone();
        tokio::spawn(async move {
            let Ok(up) = UnixStream::connect(&relay).await else { return };
            let _ = join(c, up).await;
        });
    }
}

/// ingress.sock: the relay's connections into the pod's path sockets, and
/// under CTRL=a and b its control connection, which carries TLV 0xE5
/// "control" and is handed to the control task. main binds it under a
/// temporary name and renames it into place once netshim is ready, which is
/// the signal the node program watches for (spike 28).
async fn ingress(l: UnixListener, pod_dir: String, ctl: tokio::sync::mpsc::UnboundedSender<Conn>) {
    loop {
        let Ok((mut c, _)) = l.accept().await else { continue };
        let (pod_dir, ctl) = (pod_dir.clone(), ctl.clone());
        tokio::spawn(async move {
            let Ok(Ok(mut h)) = tokio::time::timeout(std::time::Duration::from_secs(15), read_header(&mut c)).await else { return };
            if h.tlv(TLV_KIND) == Some(b"control") {
                if ctrl_mode() != "retry" { let _ = ctl.send((c, "ingress")); }
                return;
            }
            let Some(sock) = h.tlv(TLV_SOCK).map(|v| String::from_utf8_lossy(v).to_string()) else { return };
            if sock.contains('/') { return; }
            let Ok(mut up) = UnixStream::connect(format!("{pod_dir}/{sock}.sock")).await else { return }; // refused: the caller sees a close
            h.tlvs.retain(|(t, _)| *t != TLV_SOCK);
            if write_all(&mut up, &h.encode()).await.is_err() { return; }
            let _ = join(c, up).await;
        });
    }
}

/// Bind `<dir>/ingress.sock` under a temporary name, listening, mode 0666.
fn bind_ingress_tmp(dir: &str) -> std::io::Result<UnixListener> {
    let tmp = format!("{dir}/.ingress.sock.tmp");
    let _ = std::fs::remove_file(&tmp);
    let l = UnixListener::bind(&tmp)?;
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o666));
    Ok(l)
}

/// Spike 45's stand-ins: `--sim <listfile>` plays one netshim for each pod
/// directory listed, each reporting `--path-socket` names bound, with the
/// same control task and CTRL mode as a real netshim. SIM_ORDER=dial-first
/// (a negative control for part 2) dials before ingress.sock is in place.
async fn sim(list: String, names: Vec<String>) {
    let dirs: Vec<String> = std::fs::read_to_string(&list).unwrap_or_default().split_whitespace().map(String::from).collect();
    let dial_first = std::env::var("SIM_ORDER").map(|v| v == "dial-first").unwrap_or(false);
    for d in &dirs {
        let set: BoundSet = std::sync::Arc::new(Mutex::new(names.iter().cloned().collect()));
        let (_tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let (ctx, crx) = tokio::sync::mpsc::unbounded_channel();
        let label = format!("[{}]", std::path::Path::new(d).file_name().unwrap().to_string_lossy());
        std::mem::forget(_tx);
        tokio::spawn(control(d.clone(), "/nonexistent".into(), set, rx, crx, label.clone()));
        if dial_first && ctrl_mode() == "a" { dial_once(d.clone(), ctx.clone(), label.clone()).await; }
        let Ok(l) = bind_ingress_tmp(d) else { eprintln!("netshim{label}: cannot bind ingress"); continue };
        if std::fs::rename(format!("{d}/.ingress.sock.tmp"), format!("{d}/ingress.sock")).is_err() { continue; }
        tokio::spawn(ingress(l, "/nonexistent".into(), ctx.clone()));
        if !dial_first && ctrl_mode() == "a" { dial_once(d.clone(), ctx.clone(), label.clone()).await; }
    }
    eprintln!("netshim: {} stand-ins up {}", dirs.len(), ts());
    std::future::pending::<()>().await;
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::io::Result<()> {
    let t0 = std::time::Instant::now();
    if std::env::args().any(|a| a == "--fast-setup") {
        setup_fast();
    } else if !std::env::args().any(|a| a == "--no-setup") {
        setup();
    }
    let t_setup = t0.elapsed();
    let egress = arg("--egress", "/run/pamir-sock/egress.sock");
    let relay_dir = std::path::Path::new(&egress).parent().unwrap().to_str().unwrap().to_string();
    let pod_dir = arg("--pod-dir", "/run/pod");
    let a: Vec<String> = std::env::args().collect();
    let path_names: Vec<String> = a.iter().enumerate().filter(|(_, x)| *x == "--path-socket").map(|(i, _)| a[i + 1].clone()).collect();
    let bound_set: BoundSet = std::sync::Arc::new(Mutex::new(std::collections::BTreeSet::new()));
    if let Some(i) = a.iter().position(|x| x == "--sim") { sim(a[i + 1].clone(), path_names).await; return Ok(()); }
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let report_tx = tx.clone();
    let (ctl_tx, ctl_rx) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(watch_paths(pod_dir.clone(), path_names, bound_set.clone(), tx));
    tokio::spawn(control(relay_dir.clone(), pod_dir.clone(), bound_set, rx, ctl_rx, String::new()));
    for (i, x) in a.iter().enumerate() {
        if x == "--import" { tokio::spawn(import_one(a[i + 1].clone(), relay_dir.clone(), pod_dir.clone())); }
    }
    let ingress_tmp = format!("{relay_dir}/.ingress.sock.tmp");
    let il = bind_ingress_tmp(&relay_dir);
    let names = Arc::new(Mutex::new(Names::load(&arg("--names", "/run/pamir-sock/names"))));
    names.lock().unwrap().report = Some(report_tx);
    let udp = UdpSocket::bind("127.0.0.1:10302").await?;
    let n2 = names.clone();
    tokio::spawn(async move {
        let mut buf = [0u8; 512];
        loop {
            if let Ok((n, from)) = udp.recv_from(&mut buf).await {
                if let Some(r) = answer(&buf[..n], &n2) {
                    let _ = udp.send_to(&r, from).await;
                }
            }
        }
    });
    let l = TcpListener::bind("127.0.0.1:10301").await?;
    eprintln!("shim: up ({:.1} ms after start, setup {:.1} ms)", t0.elapsed().as_secs_f64() * 1e3, t_setup.as_secs_f64() * 1e3);
    // The ready signal: ingress.sock appears, renamed into place.
    // Spike 45's negative control: ORDER=dial-first (CTRL=a) dials before
    // ingress.sock is in place, RACE_DELAY_US apart, so a relay starting in
    // between finds neither end's dial.
    let dial_first = ctrl_mode() == "a" && std::env::var("ORDER").map(|v| v == "dial-first").unwrap_or(false);
    if dial_first {
        dial_once(relay_dir.clone(), ctl_tx.clone(), String::new()).await;
        let us: u64 = std::env::var("RACE_DELAY_US").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
        std::thread::sleep(std::time::Duration::from_micros(us));
    }
    match il {
        Ok(il) => {
            if std::fs::rename(&ingress_tmp, format!("{relay_dir}/ingress.sock")).is_err() { eprintln!("netshim: cannot rename ingress.sock into place"); }
            eprintln!("netshim: ingress.sock in place {}", ts());
            tokio::spawn(ingress(il, pod_dir.clone(), ctl_tx.clone()));
            // CTRL=a: dial once, now that the relay's dial would also find us
            if ctrl_mode() == "a" && !dial_first { tokio::spawn(dial_once(relay_dir.clone(), ctl_tx.clone(), String::new())); }
        }
        Err(e) => eprintln!("netshim: cannot bind {ingress_tmp}: {e}"),
    }
    // Spike 16: tell a gate in the pod's first container that the redirect is in place.
    let _ = std::fs::write(format!("{pod_dir}/.netshim-ready"), b"");
    loop {
        let (c, peer) = l.accept().await?;
        let egress = egress.clone();
        let names = names.clone();
        tokio::spawn(async move {
            let Some(dst) = orig_dst(c.as_raw_fd()) else { return };
            let ip = u32::from(*dst.ip());
            let name = names.lock().unwrap().conn(ip, true);
            struct Close(Arc<Mutex<Names>>, u32);
            impl Drop for Close { fn drop(&mut self) { self.0.lock().unwrap().conn(self.1, false); } }
            let _close = Close(names.clone(), ip);
            let Ok(mut up) = UnixStream::connect(&egress).await else { return };
            let src = match peer { std::net::SocketAddr::V4(s) => s, _ => SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0) };
            let mut h = Header { src: Some(src), dst: Some(dst), tlvs: vec![] };
            if let Some(n) = name {
                h.tlvs.push((TLV_NAME, n.into_bytes()));
            }
            if write_all(&mut up, &h.encode()).await.is_err() {
                return;
            }
            let _ = join(c, up).await;
        });
    }
}

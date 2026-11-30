//! Spike 1 (and 3, 5): a minimal Pamir node program in Rust. It drives
//! containerd only through its gRPC API (the containerd-client crate) to
//! start a gVisor pod from a small JSON pod spec: an image pulled through
//! the transfer service, a pinned network namespace with only loopback,
//! host paths bound by descriptor, the CRI grouping annotations that put
//! every container in the first one's sandbox, a cgroup, optional user
//! namespace mappings, and each container's output written to a file by
//! the shim. The spec is kept on disk so a restarted program (or machine)
//! can take its pods up again.
//!
//! usage: pamir-node <cmd> ...
//!   pull <ns> <ref>            run <pod.json>          rm <ns> <id>
//!   ps <ns>                    events                  adopt
//!   exec-fd <ns> <id> <ctr> <helper> [args..]   push-blob <ns> <file>
//!   image-check <ns> <name>   (a stand-in for the image API's list and check)

use anyhow::{anyhow, bail, Context, Result};
use client::services::v1::{
    container::Runtime, containers_client::ContainersClient, content_client::ContentClient,
    events_client::EventsClient, images_client::ImagesClient, leases_client::LeasesClient,
    snapshots::{snapshots_client::SnapshotsClient, PrepareSnapshotRequest, RemoveSnapshotRequest},
    tasks_client::TasksClient, transfer_client::TransferClient, Container, CreateContainerRequest,
    CreateTaskRequest, DeleteContainerRequest, DeleteTaskRequest, GetImageRequest,
    KillRequest, ListContainersRequest, ListTasksRequest, ReadContentRequest, StartRequest,
    SubscribeRequest, TransferOptions, TransferRequest, WriteAction, WriteContentRequest,
    CreateRequest as LeaseCreate, DeleteRequest as LeaseDelete,
};
use client::types::{transfer::{ImageStore, OciRegistry, UnpackConfiguration}, Platform};
use client::{to_any, with_namespace};
use containerd_client as client;
use prost::Message;
use prost_types::Any;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::ffi::CString;
use std::path::{Path, PathBuf};
use tonic::transport::Channel;
use tonic::Request;

const SOCK: &str = "/run/containerd/containerd.sock";
const STATE: &str = "/var/lib/pamir/pods";
const LOGS: &str = "/var/log/pamir";
const RUNSC_CONFIG: &str = "/etc/containerd/runsc-nonet.toml";
/// The snapshotter: overlayfs, or SNAPSHOTTER=<name> (spike 44: erofs).
fn snap() -> String { std::env::var("SNAPSHOTTER").unwrap_or_else(|_| "overlayfs".into()) }
const BASE_SPEC: &str = include_str!("base-spec.json");

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    // Spike 45: read one status file as pamird would.
    if args.get(1).map(String::as_str) == Some("read-status") {
        let d = open_dir(Path::new(&args[2]))?;
        match read_status(d, &args[3]) { Ok(v) => println!("read: {v}"), Err(e) => println!("refused: {e:#}") }
        unsafe { libc::close(d) };
        return Ok(());
    }
    // Spike 29: CONTAINERD_SOCK=<path> for a second containerd.
    let sock = std::env::var("CONTAINERD_SOCK").unwrap_or_else(|_| SOCK.into());
    let ch = client::connect(sock).await.context("connect containerd")?;
    match args.get(1).map(String::as_str) {
        Some("pull") => pull(&ch, &args[2], &args[3]).await,
        Some("run") => {
            let pod: Value = serde_json::from_slice(&std::fs::read(&args[2])?)?;
            run(&ch, &pod, true).await
        }
        Some("rm") => remove(&ch, &args[2], &args[3]).await,
        Some("ps") => ps(&ch, &args[2]).await,
        Some("events") => events(&ch).await,
        Some("adopt") => adopt(&ch).await,
        Some("restart") => restart(&ch, &args[2], &args[3], &args[4]).await,
        Some("exec-fd") => exec_fd(&args[2], &args[3], &args[4], &args[5], &args[6..]),
        Some("push-blob") => push_blob(&ch, &args[2], &args[3]).await,
        Some("image-check") => image_check(&ch, &args[2], &args[3]).await,
        Some("unpack") => { let t = std::time::Instant::now(); unpack_if_needed(&ch, &args[2], &args[3]).await?; println!("unpack call returned in {:?}", t.elapsed()); Ok(()) }
        _ => bail!("unknown command"),
    }
}

/// A request in `ns` under lease `lease`: containerd's GC collects a
/// snapshot no container references yet unless a lease holds it, which
/// containerd's Go client does implicitly and these bindings do not.
fn leased<T>(msg: T, ns: &str, lease: &str) -> Request<T> {
    let mut r = Request::new(msg);
    r.metadata_mut().insert("containerd-namespace", ns.parse().unwrap());
    r.metadata_mut().insert("containerd-lease", lease.parse().unwrap());
    r
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}
fn sha(s: &str) -> String {
    hex(&Sha256::digest(s.as_bytes()))
}
/// containerd and runsc ids are fixed-length hashes: runsc resolves ids by
/// prefix, so `p4` and `p4b` would be ambiguous.
fn cid(ns: &str, pod: &str, name: &str) -> String {
    sha(&format!("{ns}/{pod}/{name}"))[..24].to_string()
}

async fn pull(ch: &Channel, ns: &str, reference: &str) -> Result<()> {
    let platform = Platform { os: "linux".into(), architecture: "amd64".into(), ..Default::default() };
    let src = OciRegistry { reference: reference.into(), resolver: Default::default() };
    let dst = ImageStore {
        name: reference.into(),
        platforms: vec![platform.clone()],
        unpacks: vec![UnpackConfiguration { platform: Some(platform), snapshotter: snap() }],
        ..Default::default()
    };
    let req = TransferRequest { source: Some(to_any(&src)), destination: Some(to_any(&dst)), options: Some(TransferOptions::default()) };
    let t = std::time::Instant::now();
    TransferClient::new(ch.clone()).transfer(with_namespace!(req, ns)).await?;
    println!("pulled+unpacked {reference} into ns {ns} via transfer service in {:?}", t.elapsed());
    Ok(())
}

async fn read_blob(ch: &Channel, ns: &str, digest: &str) -> Result<Vec<u8>> {
    let mut s = ContentClient::new(ch.clone())
        .read(with_namespace!(ReadContentRequest { digest: digest.into(), offset: 0, size: 0 }, ns))
        .await?
        .into_inner();
    let mut out = Vec::new();
    while let Some(m) = s.message().await? {
        out.extend_from_slice(&m.data);
    }
    Ok(out)
}

/// Image -> (config JSON, chain id of its layers), resolving an index to linux/amd64.
async fn image_config(ch: &Channel, ns: &str, name: &str) -> Result<(Value, String)> {
    let img = ImagesClient::new(ch.clone())
        .get(with_namespace!(GetImageRequest { name: name.into() }, ns))
        .await?
        .into_inner()
        .image
        .ok_or_else(|| anyhow!("no image"))?;
    let mut desc = img.target.ok_or_else(|| anyhow!("no target"))?;
    loop {
        let body: Value = serde_json::from_slice(&read_blob(ch, ns, &desc.digest).await?)?;
        if let Some(ms) = body.get("manifests") {
            let m = ms
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["platform"]["architecture"] == "amd64" && m["platform"]["os"] == "linux")
                .ok_or_else(|| anyhow!("no amd64"))?;
            desc.digest = m["digest"].as_str().unwrap().into();
            continue;
        }
        let cfg_digest = body["config"]["digest"].as_str().unwrap();
        let cfg: Value = serde_json::from_slice(&read_blob(ch, ns, cfg_digest).await?)?;
        let mut chain = String::new();
        for d in cfg["rootfs"]["diff_ids"].as_array().unwrap() {
            let d = d.as_str().unwrap();
            chain = if chain.is_empty() { d.to_string() } else { format!("sha256:{}", sha(&format!("{chain} {d}"))) };
        }
        return Ok((cfg, chain));
    }
}

// ---- host paths by descriptor (openat2 RESOLVE_BENEATH, open_tree, move_mount) ----

#[repr(C)]
struct OpenHow { flags: u64, mode: u64, resolve: u64 }
#[repr(C)]
struct MountAttr { attr_set: u64, attr_clr: u64, propagation: u64, userns_fd: u64 }
const RESOLVE_BENEATH: u64 = 0x08;
const RESOLVE_NO_MAGICLINKS: u64 = 0x02;
const OPEN_TREE_CLONE: u32 = 1;
const AT_RECURSIVE: u32 = 0x8000;
const MOVE_MOUNT_F_EMPTY_PATH: u32 = 0x04;
const MOUNT_ATTR_RDONLY: u64 = 1;
const MOUNT_ATTR_NOSUID: u64 = 2;
const MOUNT_ATTR_NODEV: u64 = 4;
const MOUNT_ATTR_IDMAP: u64 = 0x0010_0000;

fn check(r: i64, what: &str) -> Result<i64> {
    if r < 0 {
        bail!("{what}: {}", std::io::Error::last_os_error())
    }
    Ok(r)
}

/// Resolve `rel` beneath `prefix`, clone it, apply flags (and an id map
/// when `userns_fd` is given), and attach it at `target`.
fn bind_beneath(prefix: &str, rel: &str, target: &Path, ro: bool, userns_fd: Option<i32>) -> Result<()> {
    unsafe {
        let p = CString::new(prefix)?;
        let pfd = check(libc::open(p.as_ptr(), libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC) as i64, "open prefix")? as i32;
        let how = OpenHow { flags: (libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC) as u64, mode: 0, resolve: RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS };
        let r = CString::new(rel)?;
        let dfd = check(libc::syscall(libc::SYS_openat2, pfd, r.as_ptr(), &how, std::mem::size_of::<OpenHow>()), "openat2 beneath")? as i32;
        let empty = CString::new("")?;
        let tfd = check(libc::syscall(libc::SYS_open_tree, dfd, empty.as_ptr(), OPEN_TREE_CLONE | libc::O_CLOEXEC as u32 | libc::AT_EMPTY_PATH as u32 | AT_RECURSIVE), "open_tree")? as i32;
        let mut attr = MountAttr { attr_set: MOUNT_ATTR_NOSUID | MOUNT_ATTR_NODEV, attr_clr: 0, propagation: libc::MS_SLAVE as u64, userns_fd: 0 };
        if ro {
            attr.attr_set |= MOUNT_ATTR_RDONLY;
        }
        check(libc::syscall(libc::SYS_mount_setattr, tfd, empty.as_ptr(), libc::AT_EMPTY_PATH as u32 | AT_RECURSIVE, &attr, std::mem::size_of::<MountAttr>()), "mount_setattr")?;
        if let Some(ufd) = userns_fd {
            // An id map applies only to a detached mount: set it alone,
            // non-recursively, before attaching.
            let idm = MountAttr { attr_set: MOUNT_ATTR_IDMAP, attr_clr: 0, propagation: 0, userns_fd: ufd as u64 };
            check(libc::syscall(libc::SYS_mount_setattr, tfd, empty.as_ptr(), libc::AT_EMPTY_PATH as u32, &idm, std::mem::size_of::<MountAttr>()), "mount_setattr idmap")?;
        }
        std::fs::create_dir_all(target)?;
        let t = CString::new(target.to_str().unwrap())?;
        check(libc::syscall(libc::SYS_move_mount, tfd, empty.as_ptr(), libc::AT_FDCWD, t.as_ptr(), MOVE_MOUNT_F_EMPTY_PATH), "move_mount")?;
        libc::close(tfd);
        libc::close(dfd);
        libc::close(pfd);
    }
    Ok(())
}

/// A user namespace holding the pod's mappings, for id-mapped mounts: a
/// child that unshares and waits while we write its maps.
fn userns_for(maps: &[Value]) -> Result<i32> {
    let mut child = std::process::Command::new("unshare").args(["--user", "sleep", "60"]).spawn()?;
    std::thread::sleep(std::time::Duration::from_millis(100));
    let pid = child.id();
    let m: String = maps.iter().map(|m| format!("{} {} {}\n", m["containerID"], m["hostID"], m["size"])).collect();
    std::fs::write(format!("/proc/{pid}/uid_map"), &m)?;
    std::fs::write(format!("/proc/{pid}/gid_map"), &m)?;
    let p = CString::new(format!("/proc/{pid}/ns/user"))?;
    let fd = unsafe { libc::open(p.as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC) };
    check(fd as i64, "open userns")?;
    let _ = child.kill();
    let _ = child.wait();
    Ok(fd)
}

fn netns_path(ns: &str, id: &str) -> String {
    format!("/var/run/netns/pmr{}", &sha(&format!("{ns}/{id}"))[..12])
}

fn sh(cmd: &str, args: &[&str]) -> Result<()> {
    let s = std::process::Command::new(cmd).args(args).status()?;
    if !s.success() {
        bail!("{cmd} {args:?} failed")
    }
    Ok(())
}

async fn run(ch: &Channel, pod: &Value, persist: bool) -> Result<()> {
    if let Ok(mode) = std::env::var("START") {
        if mode == "early" { return run_early(ch, pod).await; }
        return run_fast(ch, pod, &mode).await;
    }
    run_only(ch, pod, persist, None).await
}

static T0: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

/// Spike 28: one step's time since the start request, in ms.
fn tlog(label: &str) {
    let t = T0.get().map(|t| t.elapsed().as_secs_f64() * 1000.0).unwrap_or(0.0);
    println!("T {t:.1} {label}");
}

async fn task_create(ch: &Channel, ns: &str, p: &Prepared) -> Result<()> {
    TasksClient::new(ch.clone())
        .create(with_namespace!(CreateTaskRequest { container_id: p.cid.clone(), rootfs: p.mounts.clone(), stdout: p.uri.clone(), stderr: p.uri.clone(), ..Default::default() }, ns))
        .await.with_context(|| format!("create task {}", p.cid))?;
    Ok(())
}

async fn task_start(ch: &Channel, ns: &str, cid: &str) -> Result<()> {
    TasksClient::new(ch.clone())
        .start(with_namespace!(StartRequest { container_id: cid.into(), ..Default::default() }, ns))
        .await.with_context(|| format!("start task {cid}"))?;
    Ok(())
}

/// An inotify watch on the pod's directory under the socket root, set up
/// before netshim starts; `wait` returns once ingress.sock is there.
struct ReadyWatch { fd: i32, dir: PathBuf }
impl ReadyWatch {
    fn new(dir: &Path) -> Result<ReadyWatch> {
        let fd = unsafe { libc::inotify_init1(libc::IN_CLOEXEC) };
        check(fd as i64, "inotify_init1")?;
        let c = CString::new(dir.to_str().unwrap())?;
        check(unsafe { libc::inotify_add_watch(fd, c.as_ptr(), libc::IN_MOVED_TO | libc::IN_CREATE) } as i64, "inotify_add_watch")?;
        Ok(ReadyWatch { fd, dir: dir.to_path_buf() })
    }
    async fn wait(self) -> Result<()> {
        let (fd, dir) = (self.fd, self.dir);
        tokio::task::spawn_blocking(move || -> Result<()> {
            if dir.join("ingress.sock").exists() { unsafe { libc::close(fd) }; return Ok(()); }
            let mut buf = [0u8; 4096];
            loop {
                let n = unsafe { libc::read(fd, buf.as_mut_ptr() as *mut _, buf.len()) };
                check(n as i64, "read inotify")?;
                let mut off = 0usize;
                while off + 16 <= n as usize {
                    let len = u32::from_ne_bytes(buf[off + 12..off + 16].try_into().unwrap()) as usize;
                    let name = String::from_utf8_lossy(&buf[off + 16..off + 16 + len]).trim_end_matches('\0').to_string();
                    if name == "ingress.sock" { unsafe { libc::close(fd) }; return Ok(()); }
                    off += 16 + len;
                }
            }
        }).await?
    }
}

/// Netshim's readiness: READY=inotify (ingress.sock renamed into place in
/// the pod's directory) or READY=log (its log polled every 5 ms for `shim: up`).
async fn wait_ready(watch: Option<ReadyWatch>, log: &Path) -> Result<()> {
    if let Some(w) = watch { return w.wait().await; }
    while !std::fs::read_to_string(log).unwrap_or_default().contains("shim: up") {
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    Ok(())
}

/// Spike 28: a pod's start with its steps ordered by `mode` (container 0 is
/// netshim, the rest the caller's): noorder | seq | prep | create | par |
/// createfirst (the callers' tasks created before netshim's is started).
async fn run_fast(ch: &Channel, pod: &Value, mode: &str) -> Result<()> {
    let wall = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_nanos();
    T0.set(std::time::Instant::now()).ok();
    println!("T0WALL {wall}");
    let ns = pod["namespace"].as_str().unwrap();
    let id = pod["id"].as_str().unwrap();
    let image = pod["image"].as_str().unwrap();
    let dir = PathBuf::from(STATE).join(ns);
    std::fs::create_dir_all(&dir)?;
    std::fs::write(dir.join(format!(".{id}.json")), serde_json::to_vec_pretty(pod)?)?;
    std::fs::rename(dir.join(format!(".{id}.json")), dir.join(format!("{id}.json")))?;
    tlog("state file");
    let netns = netns_path(ns, id);
    if !Path::new(&netns).exists() {
        let name = Path::new(&netns).file_name().unwrap().to_str().unwrap().to_string();
        sh("ip", &["netns", "add", &name])?;
        sh("ip", &["-n", &name, "link", "set", "lo", "up"])?;
    }
    tlog("netns pinned");
    let sockdir = PathBuf::from(pod["sockdir"].as_str().unwrap_or("/nonexistent"));
    if let Some(rf) = pod.get("relayFile") {
        let f = PathBuf::from("/run/pamir/relay").join(format!("{ns}-{id}.json"));
        let t = PathBuf::from("/run/pamir/relay").join(format!(".{ns}-{id}.json"));
        // when the relay binds the pod's egress.sock, logged from a thread
        let w = ReadyWatchFor::new(&sockdir, "egress.sock")?;
        std::fs::write(&t, rf.to_string())?;
        std::fs::rename(&t, &f)?;
        tlog("relay file written");
        std::thread::spawn(move || { if w.wait_blocking() { tlog("relay bound egress.sock"); } });
    }
    let (pod_cfg, pod_chain) = image_config(ch, ns, image).await?;
    tlog("image config");
    unpack_if_needed(ch, ns, image).await?;
    tlog("unpack checked");
    let maps = pod.get("userns").and_then(Value::as_array).cloned();
    let idmapped = pod["containers"].as_array().unwrap().iter().any(|c| c["mounts"].as_array().into_iter().flatten().any(|m| m["idmap"].as_bool().unwrap_or(false)));
    // USERNS_ALWAYS=1: make the user namespace whether or not a mount needs it (as before)
    let userns = match &maps {
        Some(m) if idmapped || std::env::var("USERNS_ALWAYS").is_ok() => Some(userns_for(m)?),
        _ => None,
    };
    tlog("user namespace");
    let containers = pod["containers"].as_array().unwrap();
    let first = cid(ns, id, containers[0]["name"].as_str().unwrap());
    let logdir = PathBuf::from(LOGS).join(ns).join(id);
    std::fs::create_dir_all(&logdir)?;
    let lease = format!("pamir-run-{}", &sha(&format!("{ns}/{id}"))[..12]);
    let _ = LeasesClient::new(ch.clone()).create(with_namespace!(LeaseCreate { id: lease.clone(), labels: HashMap::new() }, ns)).await;
    tlog("lease");
    let ctx = Ctx { pod: pod.clone(), ns: ns.into(), id: id.into(), image: image.into(), pod_cfg, pod_chain, maps, userns, first, logdir: logdir.clone(), lease: lease.clone(), netns };
    let inotify = std::env::var("READY").map(|v| v == "inotify").unwrap_or(false);
    let netlog = logdir.join(format!("{}.log", containers[0]["name"].as_str().unwrap()));
    let callers: Vec<(usize, &Value)> = containers.iter().enumerate().skip(1).collect();
    let nm = |c: &Value| c["name"].as_str().unwrap().to_string();
    let net = prepare(ch, &ctx, 0, &containers[0]).await?;
    tlog("netshim prepared");
    if mode == "subfirst" {
        // probe: a caller's task created before netshim's task exists
        let p = prepare(ch, &ctx, 1, &containers[1]).await?;
        match task_create(ch, ns, &p).await {
            Ok(()) => println!("PROBE caller task create before netshim's task: accepted"),
            Err(e) => println!("PROBE caller task create before netshim's task: refused: {:#}", e),
        }
        return Ok(());
    }
    task_create(ch, ns, &net).await?;
    tlog("netshim task created");
    let watch = if inotify { Some(ReadyWatch::new(&sockdir)?) } else { None };
    match mode {
        "noorder" | "seq" => {
            task_start(ch, ns, &net.cid).await?;
            tlog("netshim started");
            if mode == "seq" { wait_ready(watch, &netlog).await?; tlog("netshim ready"); }
            for (i, c) in &callers {
                let p = prepare(ch, &ctx, *i, c).await?; tlog(&format!("{} prepared", nm(c)));
                task_create(ch, ns, &p).await?; tlog(&format!("{} task created", nm(c)));
                task_start(ch, ns, &p.cid).await?; tlog(&format!("{} started", nm(c)));
            }
        }
        "prep" | "create" | "par" | "createfirst" => {
            let ready = async {
                task_start(ch, ns, &net.cid).await?;
                tlog("netshim started");
                wait_ready(watch, &netlog).await?;
                tlog("netshim ready");
                Ok::<(), anyhow::Error>(())
            };
            let make = |i: usize, c: &'static Value| {
                let ctx = &ctx;
                async move {
                    let p = prepare(ch, ctx, i, c).await?; tlog(&format!("{} prepared", c["name"].as_str().unwrap()));
                    if mode != "prep" { task_create(ch, &ctx.ns, &p).await?; tlog(&format!("{} task created", c["name"].as_str().unwrap())); }
                    Ok::<Prepared, anyhow::Error>(p)
                }
            };
            // the pod spec outlives the start; leak a copy to give the futures 'static callers
            let cs: &'static Vec<Value> = Box::leak(Box::new(containers.clone()));
            let ahead = async {
                let mut out = Vec::new();
                if mode == "par" && cs.len() == 3 {
                    let (a, b) = tokio::join!(make(1, &cs[1]), make(2, &cs[2]));
                    out.push(a?); out.push(b?);
                } else {
                    for i in 1..cs.len() { out.push(make(i, &cs[i]).await?); }
                }
                Ok::<Vec<Prepared>, anyhow::Error>(out)
            };
            let (r, made) = if mode == "createfirst" {
                // every caller task created before netshim's task is started
                let made = ahead.await;
                (ready.await, made)
            } else {
                tokio::join!(ready, ahead)
            };
            r?;
            let made = made?;
            if mode == "prep" {
                for p in &made { task_create(ch, ns, p).await?; tlog("caller task created"); task_start(ch, ns, &p.cid).await?; tlog("caller started"); }
            } else if mode == "par" && made.len() == 2 {
                let (a, b) = tokio::join!(task_start(ch, ns, &made[0].cid), task_start(ch, ns, &made[1].cid));
                a?; b?; tlog("callers started");
            } else {
                for p in &made { task_start(ch, ns, &p.cid).await?; tlog("caller started"); }
            }
        }
        m => bail!("unknown START mode {m}"),
    }
    let _ = callers;
    LeasesClient::new(ch.clone()).delete(with_namespace!(LeaseDelete { id: lease, sync: false }, ns)).await?;
    tlog("done");
    Ok(())
}

/// Spike 28's quickest start: nothing waits on what it does not need. Every
/// container's snapshot and container object are made at once from the
/// start; the namespace is pinned meanwhile; each caller's task is created as
/// soon as netshim's exists and started the moment netshim is ready; the
/// lease is one the node program keeps (`pamir-node`), not one per pod.
async fn run_early(ch: &Channel, pod: &Value) -> Result<()> {
    let wall = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_nanos();
    T0.set(std::time::Instant::now()).ok();
    println!("T0WALL {wall}");
    let ns = pod["namespace"].as_str().unwrap();
    let id = pod["id"].as_str().unwrap();
    let image = pod["image"].as_str().unwrap();
    let dir = PathBuf::from(STATE).join(ns);
    std::fs::create_dir_all(&dir)?;
    std::fs::write(dir.join(format!(".{id}.json")), serde_json::to_vec_pretty(pod)?)?;
    std::fs::rename(dir.join(format!(".{id}.json")), dir.join(format!("{id}.json")))?;
    tlog("state file");
    let netns = netns_path(ns, id);
    let nn = netns.clone();
    let pin = tokio::task::spawn_blocking(move || -> Result<()> {
        if !Path::new(&nn).exists() {
            let name = Path::new(&nn).file_name().unwrap().to_str().unwrap().to_string();
            sh("ip", &["netns", "add", &name])?;
            sh("ip", &["-n", &name, "link", "set", "lo", "up"])?;
        }
        tlog("netns pinned");
        Ok(())
    });
    let sockdir = PathBuf::from(pod["sockdir"].as_str().unwrap_or("/nonexistent"));
    // Spike 45: ACK=socket (the relay's egress.sock, then netshim's
    // ingress.sock, each watched for in the pod's directory), ACK=status
    // (the relay's status file, then ingress.sock) or ACK=status-b (the
    // status file for both: the relay writes "netshim ready" in it). Either
    // way netshim's task starts once the relay has taken the pod's file, and
    // the callers' once netshim is ready.
    let ack = std::env::var("ACK").unwrap_or_default();
    let token = format!("{}-{}", wall, std::process::id());
    let mut relay_ack: Option<tokio::task::JoinHandle<Result<()>>> = None;
    let mut status_watch: Option<std::sync::Arc<StatusWatch>> = None;
    if let Some(rf) = pod.get("relayFile") {
        let f = PathBuf::from("/run/pamir/relay").join(format!("{ns}-{id}.json"));
        let t = PathBuf::from("/run/pamir/relay").join(format!(".{ns}-{id}.json"));
        let mut rf = rf.clone();
        rf["start"] = token.clone().into();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        if ack.starts_with("status") {
            let sw = std::sync::Arc::new(StatusWatch::new(&format!("{ns}-{id}"), &token)?);
            status_watch = Some(sw.clone());
            std::fs::write(&t, rf.to_string())?;
            std::fs::rename(&t, &f)?;
            let t_w = std::time::Instant::now();
            tlog("relay file written");
            relay_ack = Some(tokio::task::spawn_blocking(move || -> Result<()> {
                sw.wait_blocking(&|v| v["state"] == "applied", deadline)?;
                println!("ACKUS {}", t_w.elapsed().as_micros()); tlog("relay ack (status)"); Ok(())
            }));
        } else {
            let w = ReadyWatchFor::new(&sockdir, "egress.sock")?;
            std::fs::write(&t, rf.to_string())?;
            std::fs::rename(&t, &f)?;
            let t_w = std::time::Instant::now();
            tlog("relay file written");
            relay_ack = Some(tokio::task::spawn_blocking(move || -> Result<()> {
                if !w.wait_blocking() { bail!("watch failed"); }
                println!("ACKUS {}", t_w.elapsed().as_micros()); tlog("relay ack (egress.sock)"); Ok(())
            }));
            if ack.is_empty() { relay_ack = None; } // spike 28's runs: not waited on
        }
    }
    let (pod_cfg, pod_chain) = image_config(ch, ns, image).await?;
    unpack_if_needed(ch, ns, image).await?;
    tlog("image checked");
    let maps = pod.get("userns").and_then(Value::as_array).cloned();
    let idmapped = pod["containers"].as_array().unwrap().iter().any(|c| c["mounts"].as_array().into_iter().flatten().any(|m| m["idmap"].as_bool().unwrap_or(false)));
    let userns = match &maps { Some(m) if idmapped => Some(userns_for(m)?), _ => None };
    let containers = pod["containers"].as_array().unwrap();
    let first = cid(ns, id, containers[0]["name"].as_str().unwrap());
    let logdir = PathBuf::from(LOGS).join(ns).join(id);
    std::fs::create_dir_all(&logdir)?;
    let lease = "pamir-node".to_string(); // the node program's own, made once
    let ctx = Ctx { pod: pod.clone(), ns: ns.into(), id: id.into(), image: image.into(), pod_cfg, pod_chain, maps, userns, first, logdir: logdir.clone(), lease, netns };
    let netlog = logdir.join(format!("{}.log", containers[0]["name"].as_str().unwrap()));
    let watch = ReadyWatch::new(&sockdir)?;
    let (created_tx, created_rx) = tokio::sync::watch::channel(false);
    let (ready_tx, ready_rx) = tokio::sync::watch::channel(false);
    let (prepared_tx, prepared_rx) = tokio::sync::watch::channel(false);
    // EARLY_ALL=1: the callers' snapshots made alongside netshim's from the
    // start; otherwise once netshim's is made (it is on the critical path).
    let all_at_once = std::env::var("EARLY_ALL").is_ok();
    let net = async {
        let p = prepare(ch, &ctx, 0, &containers[0]).await?;
        tlog("netshim prepared");
        let _ = prepared_tx.send(true);
        pin.await??;
        task_create(ch, ns, &p).await?;
        tlog("netshim task created");
        let _ = created_tx.send(true);
        if let Some(a) = relay_ack { a.await??; }
        task_start(ch, ns, &p.cid).await?;
        tlog("netshim started");
        if ack == "status-b" {
            let sw = status_watch.clone().unwrap();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
            tokio::task::spawn_blocking(move || sw.wait_blocking(&|v| v["netshim"] == "ready", deadline)).await??;
            drop(watch);
        } else {
            wait_ready(Some(watch), &netlog).await?;
        }
        tlog("netshim ready");
        let _ = ready_tx.send(true);
        Ok::<(), anyhow::Error>(())
    };
    let caller = |i: usize| {
        let (mut created, mut ready, mut prepared, ctx) = (created_rx.clone(), ready_rx.clone(), prepared_rx.clone(), &ctx);
        async move {
            let c = &containers[i];
            let name = c["name"].as_str().unwrap();
            if !all_at_once { prepared.wait_for(|v| *v).await?; }
            let p = prepare(ch, ctx, i, c).await?;
            tlog(&format!("{name} prepared"));
            created.wait_for(|v| *v).await?;
            task_create(ch, &ctx.ns, &p).await?;
            tlog(&format!("{name} task created"));
            ready.wait_for(|v| *v).await?;
            task_start(ch, &ctx.ns, &p.cid).await?;
            tlog(&format!("{name} started"));
            Ok::<(), anyhow::Error>(())
        }
    };
    // the first failure (the relay's, say) ends the start; the callers would
    // otherwise wait for a netshim that is never started
    tokio::try_join!(net, caller(1), caller(2))?;
    tlog("done");
    Ok(())
}


/// Spike 45: the relay's status directory, which pamird reads as root
/// without trusting any name in it.
const STATUS_DIR: &str = "/run/pamir/relay-status";
const STATUS_MAX: i64 = 4096;

fn open_dir(p: &Path) -> Result<i32> {
    let c = CString::new(p.to_str().unwrap())?;
    let fd = unsafe { libc::open(c.as_ptr(), libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC) };
    check(fd as i64, "open status dir")?;
    Ok(fd)
}

/// One status file, opened beneath the directory by its descriptor
/// (openat2 with RESOLVE_BENEATH, no symlink or magic link followed, no
/// mount crossed), non-blocking so a FIFO planted there cannot hold the
/// reader, and read only if it is a regular file of one link and at most
/// 4 KiB. `name` is the one pamird computes, never one taken from an event.
fn read_status(dirfd: i32, name: &str) -> Result<Value> {
    if name.contains('/') || name.starts_with('.') { bail!("bad name"); }
    const RESOLVE_NO_XDEV: u64 = 0x01; const RESOLVE_NO_MAGICLINKS: u64 = 0x02; const RESOLVE_NO_SYMLINKS: u64 = 0x04; const RESOLVE_BENEATH: u64 = 0x08;
    let how = OpenHow { flags: (libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_NOCTTY | libc::O_CLOEXEC) as u64, mode: 0,
        resolve: RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV };
    let c = CString::new(name)?;
    let fd = unsafe { libc::syscall(libc::SYS_openat2, dirfd, c.as_ptr(), &how as *const OpenHow, std::mem::size_of::<OpenHow>()) } as i32;
    if fd < 0 { return Err(std::io::Error::last_os_error()).context("openat2"); }
    let f = unsafe { <std::fs::File as std::os::fd::FromRawFd>::from_raw_fd(fd) };
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    check(unsafe { libc::fstat(fd, &mut st) } as i64, "fstat")?;
    if st.st_mode & libc::S_IFMT != libc::S_IFREG { bail!("not a regular file (mode {:o})", st.st_mode); }
    if st.st_nlink != 1 { bail!("{} links", st.st_nlink); }
    if st.st_size > STATUS_MAX { bail!("{} bytes, over {STATUS_MAX}", st.st_size); }
    let mut buf = Vec::with_capacity(STATUS_MAX as usize + 1);
    use std::io::Read;
    f.take(STATUS_MAX as u64 + 1).read_to_end(&mut buf)?;
    if buf.len() as i64 > STATUS_MAX { bail!("grew past {STATUS_MAX} bytes"); }
    Ok(serde_json::from_slice(&buf)?)
}

/// Spike 45's addition: one inotify watch on the status directory. `wait`
/// returns the pod's status once it carries this start's token and `want`
/// holds; a "failed" status with this token fails the start with the relay's
/// reason; a status with another token (an earlier start's) is ignored.
struct StatusWatch { fd: i32, dir: i32, name: String, token: String }
impl StatusWatch {
    fn new(name: &str, token: &str) -> Result<StatusWatch> {
        let fd = unsafe { libc::inotify_init1(libc::IN_CLOEXEC | libc::IN_NONBLOCK) };
        check(fd as i64, "inotify_init1")?;
        let c = CString::new(STATUS_DIR)?;
        check(unsafe { libc::inotify_add_watch(fd, c.as_ptr(), libc::IN_MOVED_TO | libc::IN_CLOSE_WRITE) } as i64, "inotify_add_watch status")?;
        Ok(StatusWatch { fd, dir: open_dir(Path::new(STATUS_DIR))?, name: name.into(), token: token.into() })
    }
    fn wait_blocking(&self, want: &dyn Fn(&Value) -> bool, deadline: std::time::Instant) -> Result<Value> {
        let mut look = true;
        let mut buf = [0u8; 8192];
        loop {
            if look {
                if let Ok(v) = read_status(self.dir, &self.name) {
                    if v["start"].as_str() == Some(&self.token) {
                        if v["state"] == "failed" { bail!("the relay could not apply the pod's file: {}", v["why"].as_str().unwrap_or("")); }
                        if want(&v) { return Ok(v); }
                    }
                }
            }
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() { bail!("no status from the relay in 30 s"); }
            let mut p = libc::pollfd { fd: self.fd, events: libc::POLLIN, revents: 0 };
            unsafe { libc::poll(&mut p, 1, left.as_millis().min(i32::MAX as u128) as i32) };
            look = false;
            loop {
                let n = unsafe { libc::read(self.fd, buf.as_mut_ptr() as *mut _, buf.len()) };
                if n <= 0 { break; }
                let mut off = 0usize;
                while off + 16 <= n as usize {
                    let mask = u32::from_ne_bytes(buf[off + 4..off + 8].try_into().unwrap());
                    let len = u32::from_ne_bytes(buf[off + 12..off + 16].try_into().unwrap()) as usize;
                    // only an event naming this pod's file (or an overflow) is worth a read
                    if mask & libc::IN_Q_OVERFLOW != 0 || buf[off + 16..off + 16 + len].split(|b| *b == 0).next() == Some(self.name.as_bytes()) { look = true; }
                    off += 16 + len;
                }
            }
        }
    }
}

/// A blocking inotify watch for one file name appearing in a directory.
struct ReadyWatchFor { fd: i32, dir: PathBuf, name: String }
impl ReadyWatchFor {
    fn new(dir: &Path, name: &str) -> Result<ReadyWatchFor> {
        let fd = unsafe { libc::inotify_init1(libc::IN_CLOEXEC) };
        check(fd as i64, "inotify_init1")?;
        let c = CString::new(dir.to_str().unwrap())?;
        check(unsafe { libc::inotify_add_watch(fd, c.as_ptr(), libc::IN_MOVED_TO | libc::IN_CREATE) } as i64, "inotify_add_watch")?;
        Ok(ReadyWatchFor { fd, dir: dir.to_path_buf(), name: name.into() })
    }
    fn wait_blocking(self) -> bool {
        if self.dir.join(&self.name).exists() { return true; }
        let mut buf = [0u8; 4096];
        loop {
            let n = unsafe { libc::read(self.fd, buf.as_mut_ptr() as *mut _, buf.len()) };
            if n <= 0 { return false; }
            let mut off = 0usize;
            while off + 16 <= n as usize {
                let len = u32::from_ne_bytes(buf[off + 12..off + 16].try_into().unwrap()) as usize;
                if String::from_utf8_lossy(&buf[off + 16..off + 16 + len]).trim_end_matches('\0') == self.name { return true; }
                off += 16 + len;
            }
        }
    }
}

/// Spike 14: `only` starts just that container (a netshim restarted alone).
async fn run_only(ch: &Channel, pod: &Value, persist: bool, only: Option<&str>) -> Result<()> {
    let t0 = std::time::Instant::now();
    let ns = pod["namespace"].as_str().unwrap();
    let id = pod["id"].as_str().unwrap();
    let image = pod["image"].as_str().unwrap();
    if persist {
        let dir = PathBuf::from(STATE).join(ns);
        std::fs::create_dir_all(&dir)?;
        let tmp = dir.join(format!(".{id}.json"));
        std::fs::write(&tmp, serde_json::to_vec_pretty(pod)?)?;
        std::fs::rename(&tmp, dir.join(format!("{id}.json")))?;
    }
    // network mode none: a namespace holding only loopback, pinned first.
    let netns = netns_path(ns, id);
    if !Path::new(&netns).exists() {
        let name = Path::new(&netns).file_name().unwrap().to_str().unwrap().to_string();
        sh("ip", &["netns", "add", &name])?;
        sh("ip", &["-n", &name, "link", "set", "lo", "up"])?;
    }
    if image_config(ch, ns, image).await.is_err() && !image.is_empty() {
        pull(ch, ns, image).await?;
    }
    let (pod_cfg, pod_chain) = image_config(ch, ns, image).await?;
    // Spike 30: NO_UNPACK=1 starts from whatever the store holds
    if std::env::var("NO_UNPACK").is_err() {
        unpack_if_needed(ch, ns, image).await?;
    }
    let maps = pod.get("userns").and_then(Value::as_array).cloned();
    let userns = match &maps {
        Some(m) => Some(userns_for(m)?),
        None => None,
    };
    let containers = pod["containers"].as_array().unwrap();
    let first = cid(ns, id, containers[0]["name"].as_str().unwrap());
    let logdir = PathBuf::from(LOGS).join(ns).join(id);
    std::fs::create_dir_all(&logdir)?;
    let lease = format!("pamir-run-{}", &sha(&format!("{ns}/{id}"))[..12]);
    let _ = LeasesClient::new(ch.clone()).create(with_namespace!(LeaseCreate { id: lease.clone(), labels: HashMap::new() }, ns)).await;
    let ctx = Ctx { pod: pod.clone(), ns: ns.into(), id: id.into(), image: image.into(), pod_cfg: pod_cfg.clone(), pod_chain: pod_chain.clone(), maps: maps.clone(), userns, first: first.clone(), logdir: logdir.clone(), lease: lease.clone(), netns: netns.clone() };
    for (i, c) in containers.iter().enumerate() {
        let name = c["name"].as_str().unwrap();
        if only.is_some_and(|o| o != name) {
            continue;
        }
        let Prepared { cid, mounts, uri } = prepare(ch, &ctx, i, c).await?;
        TasksClient::new(ch.clone())
            .create(with_namespace!(CreateTaskRequest { container_id: cid.clone(), rootfs: mounts, stdout: uri.clone(), stderr: uri, ..Default::default() }, ns))
            .await
            .with_context(|| format!("create task {name}"))?;
        // Spike 16: DEFER_FIRST=<container> leaves the first container
        // created but not started until that container's log says `shim: up`.
        if i == 0 && only.is_none() && std::env::var("DEFER_FIRST").is_ok() {
            println!("created {ns}/{id}/{name} as {cid}, not started ({:?})", t0.elapsed());
            continue;
        }
        TasksClient::new(ch.clone())
            .start(with_namespace!(StartRequest { container_id: cid.clone(), ..Default::default() }, ns))
            .await
            .with_context(|| format!("start task {name}"))?;
        println!("started {ns}/{id}/{name} as {cid} ({:?})", t0.elapsed());
        // Spike 16: WAIT_READY=<container> holds the containers after it
        // until its log says `shim: up` (netshim in a pod with a pause root).
        if std::env::var("WAIT_READY").ok().as_deref() == Some(name) && only.is_none() {
            let log = logdir.join(format!("{name}.log"));
            while !std::fs::read_to_string(&log).unwrap_or_default().contains("shim: up") {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            println!("{name} ready ({:?})", t0.elapsed());
        }
    }
    if let (Ok(wait_for), None) = (std::env::var("DEFER_FIRST"), only) {
        let log = logdir.join(format!("{wait_for}.log"));
        while !std::fs::read_to_string(&log).unwrap_or_default().contains("shim: up") {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        println!("{wait_for} ready ({:?})", t0.elapsed());
        TasksClient::new(ch.clone())
            .start(with_namespace!(StartRequest { container_id: first.clone(), ..Default::default() }, ns))
            .await
            .context("start the first container")?;
        println!("started the first container ({:?})", t0.elapsed());
    }
    LeasesClient::new(ch.clone()).delete(with_namespace!(LeaseDelete { id: lease, sync: false }, ns)).await?;
    println!("pod {ns}/{id} up in {:?}", t0.elapsed());
    Ok(())
}


/// What a pod's start shares across its containers.
struct Ctx {
    pod: Value, ns: String, id: String, image: String, pod_cfg: Value, pod_chain: String,
    maps: Option<Vec<Value>>, userns: Option<std::os::fd::RawFd>, first: String, logdir: PathBuf, lease: String, netns: String,
}

struct Prepared { cid: String, mounts: Vec<client::types::Mount>, uri: String }

/// One container's writable layer and containerd container object, and its
/// log file: everything before its task.
async fn prepare(ch: &Channel, ctx: &Ctx, i: usize, c: &Value) -> Result<Prepared> {
    let (pod, ns, id, image, pod_cfg, pod_chain, maps, userns, first, logdir, lease, netns) =
        (&ctx.pod, ctx.ns.as_str(), ctx.id.as_str(), ctx.image.as_str(), &ctx.pod_cfg, &ctx.pod_chain, &ctx.maps, ctx.userns, &ctx.first, &ctx.logdir, ctx.lease.as_str(), &ctx.netns);
    let name = c["name"].as_str().unwrap();
        let cid = cid(ns, id, name);
        // A container may name an image of its own.
        let image = c.get("image").and_then(Value::as_str).unwrap_or(image);
        let (cfg, chain) = if image == pod["image"].as_str().unwrap() {
            (pod_cfg.clone(), pod_chain.clone())
        } else {
            image_config(ch, ns, image).await?
        };
        // rootfs snapshot (key = container id) over the image's chain. For
        // an id-mapped image, the overlay snapshotter's remap labels make it
        // chown the writable layer to the mapped root and return lowerdirs
        // with uidmap/gidmap options, which become id-mapped mounts.
        let mut labels = HashMap::new();
        if pod.get("idmapImage").and_then(Value::as_bool).unwrap_or(false) {
            if let Some(m) = &maps {
                let s: String = m.iter().map(|m| format!("{}:{}:{}", m["containerID"], m["hostID"], m["size"])).collect::<Vec<_>>().join(",");
                labels.insert("containerd.io/snapshot/uidmapping".to_string(), s.clone());
                labels.insert("containerd.io/snapshot/gidmapping".to_string(), s);
            }
        }
        let mounts = SnapshotsClient::new(ch.clone())
            .prepare(leased(PrepareSnapshotRequest { snapshotter: snap(), key: cid.clone(), parent: chain.clone(), labels }, ns, &lease))
            .await
            .map(|r| r.into_inner().mounts);
        let mounts = match mounts {
            Ok(m) => m,
            Err(e) if e.code() == tonic::Code::AlreadyExists => SnapshotsClient::new(ch.clone())
                .mounts(with_namespace!(client::services::v1::snapshots::MountsRequest { snapshotter: snap(), key: cid.clone() }, ns))
                .await?
                .into_inner()
                .mounts,
            Err(e) => return Err(e.into()),
        };
        if std::env::var("PAMIR_DEBUG").is_ok() {
            eprintln!("rootfs mounts: {mounts:?}");
        }
        // Spike 29: PQUOTA_MNT=<snapshot fs mountpoint> PQUOTA_LIMIT=<bytes>:
        // give the snapshot's upper and work directories a project id (from
        // the container id) and a block limit, before the container starts.
        if let (Ok(mnt), Ok(limit)) = (std::env::var("PQUOTA_MNT"), std::env::var("PQUOTA_LIMIT")) {
            let opt = |k: &str| mounts.iter().flat_map(|m| m.options.iter()).find_map(|o| o.strip_prefix(k).map(String::from));
            if let (Some(up), Some(work)) = (opt("upperdir="), opt("workdir=")) {
                // Spike 36: PQUOTA_POD=1 gives every snapshot of a pod one project id.
                let pid = if std::env::var("PQUOTA_POD").is_ok() { u32::from_str_radix(&sha(&format!("{ns}/{id}"))[..7], 16).unwrap() | 1 } else { u32::from_str_radix(&cid[..7], 16).unwrap() | 1 };
                let out = std::process::Command::new("/spikes/r29/pquota").args(["set", &up, &work, "--id", &pid.to_string(), "--limit", &limit, "--mnt", &mnt]).output()?;
                print!("PQUOTA {name} project {pid}:\n{}", String::from_utf8_lossy(&out.stdout));
            } else {
                println!("PQUOTA {name}: no upperdir/workdir in {mounts:?}");
            }
        }
        let mut spec: Value = serde_json::from_str(BASE_SPEC)?;
        let ic = &cfg["config"];
        let mut args: Vec<Value> = ic["Entrypoint"].as_array().cloned().unwrap_or_default();
        args.extend(ic["Cmd"].as_array().cloned().unwrap_or_default());
        if let Some(a) = c.get("args") {
            args = a.as_array().unwrap().clone();
        }
        spec["process"]["args"] = json!(args);
        if let Some(env) = ic["Env"].as_array() {
            spec["process"]["env"] = json!(env);
        }
        if let Some(u) = c.get("user") {
            spec["process"]["user"] = json!({"uid": u["uid"], "gid": u["gid"]});
        }
        if let Some(caps) = c.get("caps") {
            spec["process"]["capabilities"] = json!({"bounding": caps, "effective": caps, "permitted": caps});
        }
        spec["root"] = json!({"path": "rootfs"});
        // Spike 16: a container with no writable layer.
        if c["rootReadonly"].as_bool().unwrap_or(false) {
            spec["root"]["readonly"] = json!(true);
        }
        spec["hostname"] = json!(id);
        // Spike 35: "cgroupMount": a cgroup namespace and cgroup2 at /sys/fs/cgroup.
        if pod.get("cgroupMount").and_then(Value::as_bool).unwrap_or(false) {
            spec["linux"]["namespaces"].as_array_mut().unwrap().push(json!({"type": "cgroup"}));
            spec["mounts"].as_array_mut().unwrap().push(json!({"destination": "/sys/fs/cgroup", "type": "cgroup", "source": "cgroup", "options": ["nosuid", "noexec", "nodev", "relatime", "ro"]}));
        }
        // Spike 35: a pod's "pin" directory holds a user namespace and a
        // network namespace inside it, made and pinned by the stand-in; every
        // container joins both by path. PIN_MAPS=none leaves the mappings out.
        let pin = pod.get("pin").and_then(Value::as_str).map(String::from);
        let nss = spec["linux"]["namespaces"].as_array_mut().unwrap();
        for n in nss.iter_mut() {
            if n["type"] == "network" {
                *n = match &pin { Some(d) => json!({"type": "network", "path": format!("{d}/net")}), None => json!({"type": "network", "path": netns}) };
            }
        }
        let pin_user = std::env::var("PIN_USER").map(|v| v != "none").unwrap_or(true);
        if let (Some(d), Some(m), true) = (&pin, &maps, pin_user) {
            nss.push(json!({"type": "user", "path": format!("{d}/user")}));
            if std::env::var("PIN_MAPS").map(|v| v != "none").unwrap_or(true) {
                spec["linux"]["uidMappings"] = json!(m);
                spec["linux"]["gidMappings"] = json!(m);
            }
        } else if let Some(m) = &maps {
            nss.push(json!({"type": "user"}));
            spec["linux"]["uidMappings"] = json!(m);
            spec["linux"]["gidMappings"] = json!(m);
            // PIN_USER=none (spike 35): the network namespace by path, a new user namespace.
            // Spike 29: under runc a user namespace cannot mount sysfs for a
            // network namespace it does not own (the pod's is Pamir's): bind
            // the host's read-only instead, as rootless runtimes do. Spike 35's
            // design B: "sysBind" names a sysfs Pamir mounted in the pod's
            // network namespace, bound in its place.
            if pin.is_none() && pod.get("runtime").and_then(Value::as_str) == Some("runc") {
                let src = pod.get("sysBind").and_then(Value::as_str).unwrap_or("/sys").to_string();
                for mt in spec["mounts"].as_array_mut().unwrap().iter_mut() {
                    if mt["type"] == "sysfs" {
                        *mt = json!({"destination": "/sys", "type": "bind", "source": src, "options": ["rbind", "nosuid", "noexec", "nodev", "ro"]});
                    }
                }
            }
        }
        spec["linux"]["cgroupsPath"] = json!(format!("/pamir/{ns}/{id}/{name}"));
        // Spike 43: a container's rlimits, e.g. [{"type": "RLIMIT_NPROC", "hard": 100, "soft": 100}].
        if let Some(r) = c.get("rlimits") {
            spec["process"]["rlimits"] = r.clone();
        }
        // Spike 17: a pod's process limit.
        if let Some(p) = pod.get("pids") {
            spec["linux"]["resources"]["pids"] = json!({"limit": p});
        }
        if let Some(mem) = pod.get("memory") {
            spec["linux"]["resources"]["memory"] = json!({"limit": mem, "swap": mem});
        }
        // host paths: resolved beneath their prefix and bound by descriptor
        for (n, m) in c.get("mounts").and_then(Value::as_array).cloned().unwrap_or_default().iter().enumerate() {
            // A sentry tmpfs: the source is only the key the pod's mount
            // hints name (memory-backed, as /run/pod is).
            if let Some(key) = m.get("tmpfs").and_then(Value::as_str) {
                spec["mounts"].as_array_mut().unwrap().push(json!({"destination": m["destination"], "type": "tmpfs", "source": key, "options": ["rw"]}));
                continue;
            }
            let target = PathBuf::from(format!("/run/pamir/mounts/{ns}/{id}/{name}-{n}"));
            let ro = m["readonly"].as_bool().unwrap_or(false);
            if !target.exists() || std::fs::read_dir(&target)?.next().is_none() {
                bind_beneath(m["prefix"].as_str().unwrap(), m["path"].as_str().unwrap(), &target, ro, if m["idmap"].as_bool().unwrap_or(false) { userns } else { None })?;
            }
            let mut opts = vec![json!("rbind"), json!("rslave")];
            opts.push(json!(if ro { "ro" } else { "rw" }));
            spec["mounts"].as_array_mut().unwrap().push(json!({"destination": m["destination"], "type": "bind", "source": target, "options": opts}));
        }
        let mut ann = serde_json::Map::new();
        if let Some(a) = pod.get("annotations").and_then(Value::as_object) {
            ann.extend(a.clone());
        }
        // Spike 36: a container's own annotations, over the pod's.
        if let Some(a) = c.get("annotations").and_then(Value::as_object) {
            ann.extend(a.clone());
        }
        // Grouping: Pamir's own, taken from no spec.
        ann.insert("io.kubernetes.cri.container-type".into(), json!(if i == 0 { "sandbox" } else { "container" }));
        // (Spike 14: NO_SANDBOX_ID=1 leaves it out, for an ungrouped runc baseline.)
        if std::env::var("NO_SANDBOX_ID").is_err() {
            ann.insert("io.kubernetes.cri.sandbox-id".into(), json!(first));
        }
        ann.insert("io.kubernetes.cri.container-name".into(), json!(name));
        spec["annotations"] = Value::Object(ann);

        // Spike 29: RUNSC_CONFIG=<path> names another handler config.
        let opts = RuntimeOptions { type_url: "io.containerd.runsc.v1.options".into(), config_path: std::env::var("RUNSC_CONFIG").unwrap_or_else(|_| RUNSC_CONFIG.into()) };
        let runc = pod.get("runtime").and_then(Value::as_str) == Some("runc");
        let container = Container {
            id: cid.clone(),
            image: image.into(),
            labels: HashMap::from([("pamir.pod".into(), id.into()), ("pamir.container".into(), name.into())]),
            runtime: Some(if runc {
                Runtime { name: "io.containerd.runc.v2".into(), options: None }
            } else {
                Runtime { name: "io.containerd.runsc.v1".into(), options: Some(Any { type_url: "runtimeoptions.v1.Options".into(), value: opts.encode_to_vec() }) }
            }),
            spec: Some(Any { type_url: "types.containerd.io/opencontainers/runtime-spec/1/Spec".into(), value: serde_json::to_vec(&spec)? }),
            snapshotter: snap(),
            snapshot_key: cid.clone(),
            ..Default::default()
        };
        match ContainersClient::new(ch.clone()).create(leased(CreateContainerRequest { container: Some(container) }, ns, &lease)).await {
            Ok(_) => {}
            Err(e) if e.code() == tonic::Code::AlreadyExists => {}
            Err(e) => return Err(e.into()),
        }
        let log = logdir.join(format!("{name}.log"));
        // The runsc shim takes no file:// or binary:// URI: it opens the
        // path itself, so a plain path to a regular file is its log.
        let uri = log.display().to_string();
        std::fs::OpenOptions::new().create(true).append(true).open(&log)?;
    Ok(Prepared { cid, mounts, uri })
}

/// gVisor's (and CRI's) runtimeoptions.v1.Options: { type_url = 1; config_path = 2; }
#[derive(Clone, PartialEq, Message)]
struct RuntimeOptions {
    #[prost(string, tag = "1")]
    type_url: String,
    #[prost(string, tag = "2")]
    config_path: String,
}

async fn remove(ch: &Channel, ns: &str, id: &str) -> Result<()> {
    let list = ContainersClient::new(ch.clone())
        .list(with_namespace!(ListContainersRequest { filters: vec![format!("labels.\"pamir.pod\"=={id}")] }, ns))
        .await?
        .into_inner()
        .containers;
    for c in list.iter().rev() {
        let _ = TasksClient::new(ch.clone()).kill(with_namespace!(KillRequest { container_id: c.id.clone(), signal: 9, all: true, ..Default::default() }, ns)).await;
    }
    for c in list.iter().rev() {
        // Delete only once the task has exited, retrying while it has not.
        // containerd's API lets a container be deleted while its task
        // still exists (the Go client refuses), which orphans the task's
        // bundle across containerd restarts: never do that.
        let mut gone = false;
        for _ in 0..100 {
            match TasksClient::new(ch.clone()).delete(with_namespace!(DeleteTaskRequest { container_id: c.id.clone() }, ns)).await {
                Ok(_) => { gone = true; break }
                Err(e) if e.code() == tonic::Code::NotFound => { gone = true; break }
                Err(_) => tokio::time::sleep(std::time::Duration::from_millis(100)).await,
            }
        }
        if !gone {
            bail!("task {} did not exit; container kept", c.id);
        }
        let _ = ContainersClient::new(ch.clone()).delete(with_namespace!(DeleteContainerRequest { id: c.id.clone() }, ns)).await;
        let _ = SnapshotsClient::new(ch.clone()).remove(with_namespace!(RemoveSnapshotRequest { snapshotter: snap(), key: c.id.clone() }, ns)).await;
        // Spike 29: the container's project limit cleared after its snapshot goes.
        if let Ok(mnt) = std::env::var("PQUOTA_MNT") {
            let pid = u32::from_str_radix(&c.id[..7], 16).unwrap() | 1;
            let out = std::process::Command::new("/spikes/r29/pquota").args(["clear", "--id", &pid.to_string(), "--mnt", &mnt]).output()?;
            print!("PQUOTA clear project {pid}:\n{}", String::from_utf8_lossy(&out.stdout));
        }
    }
    let dir = format!("/run/pamir/mounts/{ns}/{id}");
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let p = CString::new(e.path().to_str().unwrap())?;
            unsafe { libc::umount2(p.as_ptr(), libc::MNT_DETACH) };
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
    let netns = netns_path(ns, id);
    let _ = sh("ip", &["netns", "delete", Path::new(&netns).file_name().unwrap().to_str().unwrap()]);
    let _ = std::fs::remove_file(PathBuf::from(STATE).join(ns).join(format!("{id}.json")));
    println!("removed {ns}/{id} ({} containers)", list.len());
    Ok(())
}

/// Spike 14: one container of a running pod stopped and started again
/// alone, on a fresh writable layer (runsc refuses a rootfs that already
/// holds its filestore file), in the same sandbox.
async fn restart(ch: &Channel, ns: &str, id: &str, name: &str) -> Result<()> {
    let pod: Value = serde_json::from_slice(&std::fs::read(PathBuf::from(STATE).join(ns).join(format!("{id}.json")))?)?;
    let c = cid(ns, id, name);
    let _ = TasksClient::new(ch.clone()).kill(with_namespace!(KillRequest { container_id: c.clone(), signal: 9, all: true, ..Default::default() }, ns)).await;
    let mut gone = false;
    for _ in 0..100 {
        match TasksClient::new(ch.clone()).delete(with_namespace!(DeleteTaskRequest { container_id: c.clone() }, ns)).await {
            Ok(_) => { gone = true; break }
            Err(e) if e.code() == tonic::Code::NotFound => { gone = true; break }
            Err(_) => tokio::time::sleep(std::time::Duration::from_millis(100)).await,
        }
    }
    if !gone {
        bail!("task {c} did not exit");
    }
    let _ = ContainersClient::new(ch.clone()).delete(with_namespace!(DeleteContainerRequest { id: c.clone() }, ns)).await;
    let _ = SnapshotsClient::new(ch.clone()).remove(with_namespace!(RemoveSnapshotRequest { snapshotter: snap(), key: c.clone() }, ns)).await;
    run_only(ch, &pod, false, Some(name)).await
}

async fn ps(ch: &Channel, ns: &str) -> Result<()> {
    let tasks = TasksClient::new(ch.clone()).list(with_namespace!(ListTasksRequest { filter: String::new() }, ns)).await?.into_inner().tasks;
    let list = ContainersClient::new(ch.clone()).list(with_namespace!(ListContainersRequest { filters: vec![] }, ns)).await?.into_inner().containers;
    for c in list {
        let t = tasks.iter().find(|t| t.id == c.id);
        println!("{} {}/{} pid={:?} status={:?}", c.id, c.labels.get("pamir.pod").cloned().unwrap_or_default(), c.labels.get("pamir.container").cloned().unwrap_or_default(), t.map(|t| t.pid), t.map(|t| t.status));
    }
    Ok(())
}

async fn events(ch: &Channel) -> Result<()> {
    let mut s = EventsClient::new(ch.clone())
        .subscribe(Request::new(SubscribeRequest { filters: vec!["topic~=/tasks/".into()] }))
        .await?
        .into_inner();
    while let Some(e) = s.message().await? {
        let any = e.event.unwrap_or_default();
        let detail = match e.topic.as_str() {
            "/tasks/exit" => format!("{:?}", client::events::TaskExit::decode(any.value.as_slice())?),
            "/tasks/oom" => format!("{:?}", client::events::TaskOom::decode(any.value.as_slice())?),
            _ => any.type_url.clone(),
        };
        println!("{} {} {}", e.namespace, e.topic, detail);
    }
    Ok(())
}

/// Take pods up again from the specs on disk: a pod whose tasks all run is
/// adopted; one with none (the machine restarted) is started again if
/// declared and reported as died with the machine otherwise.
async fn adopt(ch: &Channel) -> Result<()> {
    let Ok(nss) = std::fs::read_dir(STATE) else { return Ok(()) };
    for nsd in nss.flatten() {
        let ns = nsd.file_name().to_str().unwrap().to_string();
        let tasks = TasksClient::new(ch.clone()).list(with_namespace!(ListTasksRequest { filter: String::new() }, ns.as_str())).await?.into_inner().tasks;
        for f in std::fs::read_dir(nsd.path())?.flatten() {
            if f.file_name().to_str().unwrap().starts_with('.') {
                continue;
            }
            let pod: Value = serde_json::from_slice(&std::fs::read(f.path())?)?;
            let id = pod["id"].as_str().unwrap();
            let want: Vec<String> = pod["containers"].as_array().unwrap().iter().map(|c| cid(&ns, id, c["name"].as_str().unwrap())).collect();
            let running = want.iter().filter(|c| tasks.iter().any(|t| &t.id == *c && t.status == 2)).count();
            if running == want.len() {
                println!("adopted {ns}/{id}: {running} containers running");
            } else if pod["declared"].as_bool().unwrap_or(false) {
                println!("{ns}/{id}: {running}/{} running, declared: starting again", want.len());
                // A fresh writable layer, as a new container: the old
                // snapshot keeps runsc's rootfs filestore file, and runsc
                // refuses a rootfs that already has one.
                remove(ch, &ns, id).await?;
                run(ch, &pod, true).await?;
            } else {
                println!("{ns}/{id}: {running}/{} running, namespace pod: died with the machine", want.len());
            }
        }
    }
    Ok(())
}

/// Run a helper the caller names by path, by descriptor, through runsc
/// itself: containerd's exec cannot carry a descriptor.
fn exec_fd(ns: &str, id: &str, ctr: &str, helper: &str, args: &[String]) -> Result<()> {
    use std::os::fd::AsRawFd;
    let f = std::fs::File::open(helper)?;
    let fd = f.as_raw_fd();
    unsafe { libc::fcntl(fd, libc::F_SETFD, 0) };
    let proc_json = json!({"args": args, "env": ["PAMIR_EXEC=1"], "cwd": "/", "user": {"uid": 0, "gid": 0},
        "capabilities": {"bounding": [], "effective": [], "permitted": []}});
    let pj = format!("/run/pamir/exec-{}.json", std::process::id());
    std::fs::create_dir_all("/run/pamir")?;
    std::fs::write(&pj, proc_json.to_string())?;
    let st = std::process::Command::new("runsc")
        .args([&format!("--root=/run/containerd/runsc/{ns}"), "exec", "--process", &pj, "--exec-fd", &fd.to_string(), &cid(ns, id, ctr)])
        .status()?;
    let _ = std::fs::remove_file(&pj);
    println!("exit status {:?}", st.code());
    Ok(())
}

/// Stream a file into the content store under a lease, as the registry's
/// blob upload would, checking the digest as it lands.
async fn push_blob(ch: &Channel, ns: &str, file: &str) -> Result<()> {
    let data = std::fs::read(file)?;
    let digest = format!("sha256:{}", hex(&Sha256::digest(&data)));
    let lid = format!("pamir-upload-{}", &digest[7..19]);
    let lease = LeasesClient::new(ch.clone())
        .create(with_namespace!(LeaseCreate { id: lid.clone(), labels: HashMap::new() }, ns))
        .await?
        .into_inner()
        .lease
        .unwrap();
    let total = data.len() as i64;
    let mut v = vec![WriteContentRequest { action: WriteAction::Stat as i32, r#ref: lid.clone(), ..Default::default() }];
    let mut off = 0usize;
    for c in data.chunks(1 << 20) {
        v.push(WriteContentRequest { action: WriteAction::Write as i32, r#ref: lid.clone(), offset: off as i64, total, data: c.to_vec(), ..Default::default() });
        off += c.len();
    }
    v.push(WriteContentRequest { action: WriteAction::Commit as i32, r#ref: lid.clone(), total, expected: digest.clone(), offset: off as i64, ..Default::default() });
    let mut req = Request::new(tokio_stream::iter(v));
    req.metadata_mut().insert("containerd-namespace", ns.parse()?);
    req.metadata_mut().insert("containerd-lease", lease.id.parse()?);
    let mut resp = ContentClient::new(ch.clone()).write(req).await?.into_inner();
    while let Some(m) = resp.message().await? {
        if m.action == WriteAction::Commit as i32 {
            println!("committed {} ({} bytes) under lease {}", m.digest, m.offset, lease.id);
        }
    }
    if std::env::var("DROP_LEASE").is_ok() {
        LeasesClient::new(ch.clone()).delete(with_namespace!(LeaseDelete { id: lease.id, sync: true }, ns)).await?;
        println!("lease dropped");
    }
    Ok(())
}

/// Stand-in for the image API's check: is the image's record there, is
/// every blob its manifest names in the content store (and with which
/// labels), and is it unpacked for the overlayfs snapshotter.
async fn image_check(ch: &Channel, ns: &str, name: &str) -> Result<()> {
    use client::services::v1::{InfoRequest, ListImagesRequest};
    let list = ImagesClient::new(ch.clone()).list(with_namespace!(ListImagesRequest { filters: vec![] }, ns)).await?.into_inner().images;
    println!("images in {ns}: {:?}", list.iter().map(|i| i.name.clone()).collect::<Vec<_>>());
    let Some(img) = list.iter().find(|i| i.name == name) else { bail!("{name} not listed") };
    let mut digests = vec![img.target.clone().unwrap().digest];
    let mut i = 0;
    while i < digests.len() {
        let d = digests[i].clone();
        i += 1;
        let info = ContentClient::new(ch.clone()).info(with_namespace!(InfoRequest { digest: d.clone() }, ns)).await;
        match info {
            Ok(r) => {
                let info = r.into_inner().info.unwrap();
                let mut labels: Vec<String> = info.labels.keys().map(|k| k.split('.').take(4).collect::<Vec<_>>().join(".")).collect();
                labels.sort(); labels.dedup();
                println!("  {} {} bytes, labels: {:?}", &d[..19], info.size, labels);
            }
            Err(e) => { println!("  {} MISSING: {}", &d[..19], e.message()); continue }
        }
        if let Ok(body) = serde_json::from_slice::<Value>(&read_blob(ch, ns, &d).await.unwrap_or_default()) {
            for m in body["manifests"].as_array().into_iter().flatten() {
                if m["platform"]["architecture"] == "amd64" || m["platform"].is_null() { digests.push(m["digest"].as_str().unwrap().into()); }
            }
            if let Some(c) = body["config"]["digest"].as_str() { digests.push(c.into()); }
            for l in body["layers"].as_array().into_iter().flatten() { digests.push(l["digest"].as_str().unwrap().into()); }
        }
    }
    let (_, chain) = image_config(ch, ns, name).await?;
    let st = SnapshotsClient::new(ch.clone()).stat(with_namespace!(client::services::v1::snapshots::StatSnapshotRequest { snapshotter: snap(), key: chain.clone() }, ns)).await;
    println!("  unpacked for overlayfs (snapshot {}): {}", &chain[..19], if st.is_ok() { "yes" } else { "no" });
    Ok(())
}

/// Unpack an image whose layers are in the content store but which has no
/// snapshot under its chain id (one a builder wrote straight into the
/// store, say): per layer, Prepare, Diff Apply, Commit under the chain id,
/// under a lease; then label the image's config with
/// containerd.io/gc.ref.snapshot.overlayfs, as containerd's own unpack does,
/// so the collector keeps the snapshot as long as the image record exists.
async fn unpack_if_needed(ch: &Channel, ns: &str, image: &str) -> Result<()> {
    use client::services::v1::{diff_client::DiffClient, snapshots::{CommitSnapshotRequest, StatSnapshotRequest}, ApplyRequest, Info, UpdateRequest};
    let (_, chain) = image_config(ch, ns, image).await?;
    if SnapshotsClient::new(ch.clone()).stat(with_namespace!(StatSnapshotRequest { snapshotter: snap(), key: chain.clone() }, ns)).await.is_ok() {
        return Ok(());
    }
    let t = std::time::Instant::now();
    let img = ImagesClient::new(ch.clone()).get(with_namespace!(GetImageRequest { name: image.into() }, ns)).await?.into_inner().image.unwrap();
    let mut d = img.target.unwrap().digest;
    let man: Value = loop {
        let b: Value = serde_json::from_slice(&read_blob(ch, ns, &d).await?)?;
        if let Some(ms) = b.get("manifests") {
            d = ms.as_array().unwrap().iter().find(|m| m["platform"]["architecture"] == "amd64").unwrap()["digest"].as_str().unwrap().into();
            continue;
        }
        break b;
    };
    let cfg_d = man["config"]["digest"].as_str().unwrap().to_string();
    let cfg: Value = serde_json::from_slice(&read_blob(ch, ns, &cfg_d).await?)?;
    let lease = format!("pamir-unpack-{}", &chain[7..19]);
    let _ = LeasesClient::new(ch.clone()).create(with_namespace!(LeaseCreate { id: lease.clone(), labels: HashMap::new() }, ns)).await;
    let mut parent = String::new();
    for (i, l) in man["layers"].as_array().unwrap().iter().enumerate() {
        let diff_id = cfg["rootfs"]["diff_ids"][i].as_str().unwrap();
        let c = if parent.is_empty() { diff_id.to_string() } else { format!("sha256:{}", sha(&format!("{parent} {diff_id}"))) };
        if SnapshotsClient::new(ch.clone()).stat(with_namespace!(StatSnapshotRequest { snapshotter: snap(), key: c.clone() }, ns)).await.is_err() {
            // Spike 30: UNPACK_KEY=unique gives each unpack keys of its own (as
            // containerd's unpacker does); a commit that finds the snapshot
            // already made counts as done.
            let unique = std::env::var("UNPACK_KEY").map(|v| v == "unique").unwrap_or(false);
            let key = if unique { format!("pamir-extract-{}-{}-{}", &c[7..19], std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_nanos()) } else { format!("pamir-extract-{}", &c[7..19]) };
            let mounts = SnapshotsClient::new(ch.clone()).prepare(leased(PrepareSnapshotRequest { snapshotter: snap(), key: key.clone(), parent: parent.clone(), labels: HashMap::new() }, ns, &lease)).await?.into_inner().mounts;
            let desc = client::types::Descriptor { media_type: l["mediaType"].as_str().unwrap().into(), digest: l["digest"].as_str().unwrap().into(), size: l["size"].as_i64().unwrap(), annotations: HashMap::new() };
            let tl = std::time::Instant::now();
            DiffClient::new(ch.clone()).apply(leased(ApplyRequest { diff: Some(desc), mounts, payloads: HashMap::new(), sync_fs: false }, ns, &lease)).await?;
            let ta = tl.elapsed();
            match SnapshotsClient::new(ch.clone()).commit(leased(CommitSnapshotRequest { snapshotter: snap(), name: c.clone(), key: key.clone(), labels: HashMap::new() }, ns, &lease)).await {
                Ok(_) => {}
                Err(e) if unique && e.code() == tonic::Code::AlreadyExists => {
                    println!("LAYER {i} {} committed by another unpack meanwhile; this one's work discarded", &c[7..19]);
                    let _ = SnapshotsClient::new(ch.clone()).remove(with_namespace!(RemoveSnapshotRequest { snapshotter: snap(), key: key.clone() }, ns)).await;
                }
                Err(e) => return Err(e.into()),
            }
            // Spike 30: each layer's apply and commit time
            if std::env::var("TIMING").is_ok() {
                println!("LAYER {i} {} compressed {} bytes: apply {:.0} ms, commit {:.0} ms", &c[7..19], l["size"], ta.as_secs_f64() * 1e3, (tl.elapsed() - ta).as_secs_f64() * 1e3);
            }
        } else if std::env::var("TIMING").is_ok() {
            println!("LAYER {i} {} already unpacked", &c[7..19]);
        }
        parent = c;
    }
    let mut labels = HashMap::new();
    labels.insert(format!("containerd.io/gc.ref.snapshot.{}", snap()), chain.clone());
    ContentClient::new(ch.clone()).update(with_namespace!(UpdateRequest {
        info: Some(Info { digest: cfg_d, labels, ..Default::default() }),
        update_mask: Some(prost_types::FieldMask { paths: vec![format!("labels.containerd.io/gc.ref.snapshot.{}", snap())] }),
    }, ns)).await?;
    LeasesClient::new(ch.clone()).delete(with_namespace!(LeaseDelete { id: lease, sync: false }, ns)).await?;
    println!("unpacked {image} ({} layers) in {:?}", man["layers"].as_array().unwrap().len(), t.elapsed());
    Ok(())
}

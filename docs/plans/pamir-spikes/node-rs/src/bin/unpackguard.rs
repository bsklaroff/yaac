//! Request spike 8: unpack an image the way Pamir would, with a watcher that
//! cancels the request once free space under the store falls below a reserve.
//!   diff mode: for an image already in the content store, per layer under a
//!     lease: snapshot Prepare, Diff Apply (the call that writes), Commit.
//!   transfer mode: a pull-and-unpack from a registry through the transfer
//!     service (one call).
//! The watcher statfs()es <mount> every <interval> ms; when free < reserve it
//! drops the call (gRPC cancel). Afterwards it samples free space every 10 ms
//! until it has not changed for 2 s, to find when writing really stopped, then
//! lists what is left, removes the active snapshot and the lease, and reports.
//! usage: unpackguard <sock> <ns> <diff|transfer> <image-or-ref> <mount> <reserve-MB> <interval-ms|none>
use client::services::v1::{
    diff_client::DiffClient, images_client::ImagesClient, leases_client::LeasesClient,
    snapshots::{snapshots_client::SnapshotsClient, CommitSnapshotRequest, ListSnapshotsRequest, PrepareSnapshotRequest, RemoveSnapshotRequest},
    transfer_client::TransferClient, ApplyRequest, CreateRequest as LeaseCreate, DeleteRequest as LeaseDelete, GetImageRequest, ReadContentRequest,
    content_client::ContentClient, TransferOptions, TransferRequest,
};
use client::types::{transfer::{ImageStore, OciRegistry, RegistryResolver, UnpackConfiguration}, Descriptor, Platform};
use client::{to_any, with_namespace};
use containerd_client as client;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::time::{Duration, Instant};
use tonic::transport::Channel;
use tonic::Request;

fn free_bytes(mount: &str) -> u64 {
    let c = std::ffi::CString::new(mount).unwrap();
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    unsafe { libc::statvfs(c.as_ptr(), &mut s) };
    s.f_bavail as u64 * s.f_frsize as u64
}
fn mb(b: u64) -> f64 { b as f64 / 1048576.0 }

fn leased<T>(msg: T, ns: &str, lease: &str) -> Request<T> {
    let mut r = Request::new(msg);
    r.metadata_mut().insert("containerd-namespace", ns.parse().unwrap());
    r.metadata_mut().insert("containerd-lease", lease.parse().unwrap());
    r
}

async fn blob(ch: &Channel, ns: &str, d: &str) -> Vec<u8> {
    let mut s = ContentClient::new(ch.clone()).read(with_namespace!(ReadContentRequest { digest: d.into(), offset: 0, size: 0 }, ns)).await.unwrap().into_inner();
    let mut out = Vec::new();
    while let Some(m) = s.message().await.unwrap() { out.extend_from_slice(&m.data); }
    out
}

/// The unpack itself; returns the error text if containerd refused.
async fn unpack_diff(ch: Channel, ns: String, image: String, lease: String, keys: std::sync::Arc<std::sync::Mutex<Vec<String>>>) -> Result<(), String> {
    let img = ImagesClient::new(ch.clone()).get(with_namespace!(GetImageRequest { name: image.clone() }, ns.as_str())).await.map_err(|e| e.to_string())?.into_inner().image.unwrap();
    let man: Value = serde_json::from_slice(&blob(&ch, &ns, &img.target.unwrap().digest).await).unwrap();
    let cfg: Value = serde_json::from_slice(&blob(&ch, &ns, man["config"]["digest"].as_str().unwrap()).await).unwrap();
    let mut parent = String::new();
    for (i, l) in man["layers"].as_array().unwrap().iter().enumerate() {
        let diff_id = cfg["rootfs"]["diff_ids"][i].as_str().unwrap().to_string();
        let chain = if parent.is_empty() { diff_id.clone() } else { format!("sha256:{}", Sha256::digest(format!("{parent} {diff_id}").as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>()) };
        let key = format!("r8-{}-{i}", std::process::id());
        keys.lock().unwrap().push(key.clone());
        let mounts = SnapshotsClient::new(ch.clone()).prepare(leased(PrepareSnapshotRequest { snapshotter: "overlayfs".into(), key: key.clone(), parent: parent.clone(), labels: HashMap::new() }, &ns, &lease)).await.map_err(|e| e.to_string())?.into_inner().mounts;
        let desc = Descriptor { media_type: l["mediaType"].as_str().unwrap().into(), digest: l["digest"].as_str().unwrap().into(), size: l["size"].as_i64().unwrap(), annotations: HashMap::new() };
        DiffClient::new(ch.clone()).apply(leased(ApplyRequest { diff: Some(desc), mounts, payloads: HashMap::new(), sync_fs: false }, &ns, &lease)).await.map_err(|e| format!("apply: {} ({:?})", e.message(), e.code()))?;
        SnapshotsClient::new(ch.clone()).commit(leased(CommitSnapshotRequest { snapshotter: "overlayfs".into(), name: chain.clone(), key, labels: HashMap::new() }, &ns, &lease)).await.map_err(|e| e.to_string())?;
        parent = chain;
    }
    Ok(())
}

async fn unpack_transfer(ch: Channel, ns: String, reference: String) -> Result<(), String> {
    let platform = Platform { os: "linux".into(), architecture: "amd64".into(), ..Default::default() };
    let src = OciRegistry { reference: reference.clone(), resolver: Some(RegistryResolver { default_scheme: "http".into(), ..Default::default() }) };
    let dst = ImageStore { name: reference, platforms: vec![platform.clone()], unpacks: vec![UnpackConfiguration { platform: Some(platform), snapshotter: "overlayfs".into() }], ..Default::default() };
    TransferClient::new(ch).transfer(with_namespace!(TransferRequest { source: Some(to_any(&src)), destination: Some(to_any(&dst)), options: Some(TransferOptions::default()) }, ns.as_str()))
        .await.map(|_| ()).map_err(|e| format!("transfer: {} ({:?})", e.message(), e.code()))
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let a: Vec<String> = std::env::args().collect();
    let (sock, ns, mode, image, mount) = (a[1].clone(), a[2].clone(), a[3].clone(), a[4].clone(), a[5].clone());
    let reserve = a[6].parse::<u64>().unwrap() << 20;
    let interval: Option<u64> = a[7].parse().ok();
    let ch = client::connect(&sock).await.unwrap();
    let lease = format!("r8-lease-{}", std::process::id());
    LeasesClient::new(ch.clone()).create(with_namespace!(LeaseCreate { id: lease.clone(), labels: HashMap::new() }, ns.as_str())).await.unwrap();
    let keys = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let free0 = free_bytes(&mount);
    let t0 = Instant::now();
    let work = {
        let (ch, ns, image, lease, keys) = (ch.clone(), ns.clone(), image.clone(), lease.clone(), keys.clone());
        async move { if mode == "diff" { unpack_diff(ch, ns, image, lease, keys).await } else { unpack_transfer(ch, ns, image).await } }
    };
    tokio::pin!(work);
    let mut min_free = free0;
    let outcome = loop {
        let tick = tokio::time::sleep(Duration::from_millis(interval.unwrap_or(1000)));
        tokio::select! {
            r = &mut work => break match r { Ok(()) => "completed".to_string(), Err(e) => format!("failed: {e}") },
            _ = tick => {
                let f = free_bytes(&mount); min_free = min_free.min(f);
                if interval.is_some() && f < reserve {
                    break format!("cancelled by the watcher at {:.0} MB free ({:.2} s in)", mb(f), t0.elapsed().as_secs_f64());
                }
            }
        }
    };
    drop(work); // a cancel drops the call: tonic cancels the RPC
    let t_end = Instant::now();
    // When did writing really stop?
    let (mut last, mut last_change) = (free_bytes(&mount), Instant::now());
    while last_change.elapsed() < Duration::from_secs(2) {
        tokio::time::sleep(Duration::from_millis(10)).await;
        let f = free_bytes(&mount);
        min_free = min_free.min(f);
        if f != last { last = f; last_change = Instant::now(); }
    }
    let stop_ms = last_change.duration_since(t_end).as_millis();
    let snaps = SnapshotsClient::new(ch.clone()).list(with_namespace!(ListSnapshotsRequest { snapshotter: "overlayfs".into(), filters: vec![] }, ns.as_str())).await;
    let snap_list: Vec<String> = match snaps { Ok(s) => { let mut s = s.into_inner(); let mut v = Vec::new(); while let Ok(Some(m)) = s.message().await { for i in m.info { v.push(format!("{}({:?})", i.name, i.kind)); } } v } Err(e) => vec![format!("list failed: {e}")] };
    println!("mode={} image={} reserve={} MB interval={:?}", a[3], image, reserve >> 20, interval);
    println!("  outcome: {outcome}");
    println!("  free: {:.0} MB before, {:.0} MB lowest, {:.0} MB once writing stopped; writing stopped {stop_ms} ms after the call ended", mb(free0), mb(min_free), mb(last));
    println!("  snapshots left: {:?}", snap_list);
    for k in keys.lock().unwrap().iter() {
        let _ = SnapshotsClient::new(ch.clone()).remove(with_namespace!(RemoveSnapshotRequest { snapshotter: "overlayfs".into(), key: k.clone() }, ns.as_str())).await;
    }
    let _ = LeasesClient::new(ch.clone()).delete(with_namespace!(LeaseDelete { id: lease, sync: true }, ns.as_str())).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    println!("  free after removing its snapshots and lease: {:.0} MB", mb(free_bytes(&mount)));
}

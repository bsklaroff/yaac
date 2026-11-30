//! Spike 34: a stand-in for the registry's index of which repositories hold
//! which blobs, kept only in memory, over containerd's API.
//!
//!   regindex seed <ns> <repos> <tags>      image records of realistic shape
//!   regindex index <ns>                    build the index; time, memory, what bounds it
//!   regindex watch <ns>                    build, then keep it current from containerd's
//!                                          events; reconnect and rebuild when the stream
//!                                          breaks; print each change and its delay
//!   regindex lease <ns> <repo> <expire-secs> [digest]
//!                                          a lease labelled with its repository: an upload
//!                                          (a new blob written under it) or, with a digest,
//!                                          a cross-repository mount of a blob already there
//!   regindex leases <ns>                   the leases and their repositories, as read back
//!   regindex dlcheck <ns> <digest> <n>     a blob's download n times, with and without the
//!                                          membership check
//!   regindex counts <ns>                   each repository's bytes from the index
use anyhow::{Context, Result};
use containerd_client as client;
use client::services::v1::{
    content_client::ContentClient, events_client::EventsClient, images_client::ImagesClient,
    leases_client::LeasesClient, AddResourceRequest, CreateImageRequest, CreateRequest as LeaseCreate,
    GetImageRequest, Image, ListImagesRequest, ListRequest as LeaseList, ReadContentRequest, Resource,
    SubscribeRequest, WriteAction, WriteContentRequest,
};
use client::types::Descriptor;
use client::with_namespace;
use prost::Message;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};
use tonic::transport::Channel;
use tonic::Request;

const SOCK: &str = "/run/containerd/containerd.sock";
const REPO_LABEL: &str = "pamir.dev/repository";
const MT_MANIFEST: &str = "application/vnd.oci.image.manifest.v1+json";
const MT_CONFIG: &str = "application/vnd.oci.image.config.v1+json";
const MT_LAYER: &str = "application/vnd.oci.image.layer.v1.tar+gzip";

fn sha(b: &[u8]) -> String { format!("sha256:{}", Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect::<String>()) }
fn rss_kb() -> u64 {
    std::fs::read_to_string("/proc/self/status").unwrap_or_default().lines()
        .find(|l| l.starts_with("VmRSS:")).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse().ok()).unwrap_or(0)
}
fn now_s() -> f64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs_f64() }
fn repo_of(image: &str) -> String {
    // registry.local/<repo>:<tag> -> <repo>
    let s = image.split_once('/').map(|x| x.1).unwrap_or(image);
    s.rsplit_once(':').map(|x| x.0).unwrap_or(s).to_string()
}

async fn write_blob(ch: &Channel, ns: &str, lease: &str, data: &[u8], labels: HashMap<String, String>) -> Result<String> {
    let digest = sha(data);
    let r = format!("w-{}", &digest[7..23]);
    let total = data.len() as i64;
    let v = vec![
        WriteContentRequest { action: WriteAction::Write as i32, r#ref: r.clone(), total, offset: 0, data: data.to_vec(), ..Default::default() },
        WriteContentRequest { action: WriteAction::Commit as i32, r#ref: r.clone(), total, expected: digest.clone(), offset: total, labels, ..Default::default() },
    ];
    let mut req = Request::new(tokio_stream::iter(v));
    req.metadata_mut().insert("containerd-namespace", ns.parse()?);
    req.metadata_mut().insert("containerd-lease", lease.parse()?);
    match ContentClient::new(ch.clone()).write(req).await {
        Ok(resp) => { let mut s = resp.into_inner(); while s.message().await?.is_some() {} }
        Err(e) if e.code() == tonic::Code::AlreadyExists => {}
        Err(e) => return Err(e.into()),
    }
    Ok(digest)
}

async fn read_blob(ch: &Channel, ns: &str, digest: &str) -> Result<Vec<u8>> {
    let mut s = ContentClient::new(ch.clone()).read(with_namespace!(ReadContentRequest { digest: digest.into(), offset: 0, size: 0 }, ns)).await?.into_inner();
    let mut out = Vec::new();
    while let Some(m) = s.message().await? { out.extend_from_slice(&m.data); }
    Ok(out)
}

/// Image records of realistic shape: base families shared across repositories,
/// layers shared within a repository, and a few of each tag's own.
async fn seed(ch: &Channel, ns: &str, repos: usize, tags: usize) -> Result<()> {
    let t0 = Instant::now();
    let lease = "regindex-seed";
    let _ = LeasesClient::new(ch.clone()).create(with_namespace!(LeaseCreate { id: lease.into(), labels: HashMap::new() }, ns)).await;
    let layer = |kind: &str, a: usize, b: usize, size: i64| -> (String, i64) { (sha(format!("{kind}-{a}-{b}").as_bytes()), size) };
    let mut rng: u64 = 0x9E3779B97F4A7C15;
    let mut rnd = move |n: u64| { rng ^= rng << 13; rng ^= rng >> 7; rng ^= rng << 17; rng % n };
    let mut images = Vec::new();
    for t in 0..tags {
        let r = t % repos;
        let fam = r % 10;
        let mut layers: Vec<(String, i64)> = (0..8).map(|k| layer("base", fam, k, (5 + (k * 9) as i64) << 20)).collect();
        for k in 0..(2 + (r % 5)) { layers.push(layer("repo", r, k, (1 + rnd(20) as i64) << 20)); }
        let own = rnd(5) as usize;
        for k in 0..own { layers.push(layer("tag", t, k, 100_000 + rnd(5_000_000) as i64)); }
        images.push((format!("registry.local/project-{r:03}/app:tag-{t:05}"), layers));
    }
    // blobs (config + manifest) written 32 at a time
    use futures::stream::{self, StreamExt};
    let results: Vec<Result<(String, String, i64)>> = stream::iter(images.into_iter()).map(|(name, layers)| {
        let ch = ch.clone();
        async move {
            let cfg = json!({"architecture": "amd64", "os": "linux", "rootfs": {"type": "layers", "diff_ids": layers.iter().map(|l| l.0.replace("sha256:", "sha256:d")).collect::<Vec<_>>()}, "config": {"Env": ["PATH=/usr/bin"], "Labels": {"image": name}}});
            let cfg_b = serde_json::to_vec(&cfg)?;
            let cfg_d = write_blob(&ch, ns, lease, &cfg_b, HashMap::new()).await?;
            let man = json!({"schemaVersion": 2, "mediaType": MT_MANIFEST,
                "config": {"mediaType": MT_CONFIG, "digest": cfg_d, "size": cfg_b.len()},
                "layers": layers.iter().map(|l| json!({"mediaType": MT_LAYER, "digest": l.0, "size": l.1})).collect::<Vec<_>>()});
            let man_b = serde_json::to_vec(&man)?;
            let labels = HashMap::from([("containerd.io/gc.ref.content.config".to_string(), cfg_d.clone())]);
            let man_d = write_blob(&ch, ns, lease, &man_b, labels).await?;
            Ok((name, man_d, man_b.len() as i64))
        }
    }).buffer_unordered(32).collect().await;
    let mut n = 0;
    for r in results {
        let (name, man_d, size) = r?;
        let img = Image { name, target: Some(Descriptor { media_type: MT_MANIFEST.into(), digest: man_d, size, annotations: HashMap::new() }), ..Default::default() };
        match ImagesClient::new(ch.clone()).create(with_namespace!(CreateImageRequest { image: Some(img), ..Default::default() }, ns)).await {
            Ok(_) => n += 1,
            Err(e) if e.code() == tonic::Code::AlreadyExists => n += 1,
            Err(e) => return Err(e.into()),
        }
    }
    println!("seeded {n} image records over {repos} repositories in {:?}", t0.elapsed());
    Ok(())
}

/// The index: which repositories hold which blobs, and each blob's size.
#[derive(Default)]
struct Index {
    by_repo: HashMap<String, HashSet<String>>,
    by_image: HashMap<String, (String, Vec<String>)>, // image -> (repo, its blobs)
    by_lease: HashMap<String, (String, Vec<String>)>, // lease -> (repo, its blobs)
    size: HashMap<String, i64>,
}
impl Index {
    fn add_image(&mut self, name: &str, man_d: &str, man_size: i64, man: &Value) {
        let repo = repo_of(name);
        let mut blobs = vec![man_d.to_string()];
        self.size.insert(man_d.into(), man_size);
        if let Some(c) = man.get("config") { let d = c["digest"].as_str().unwrap_or("").to_string(); self.size.insert(d.clone(), c["size"].as_i64().unwrap_or(0)); blobs.push(d); }
        for l in man["layers"].as_array().into_iter().flatten() { let d = l["digest"].as_str().unwrap_or("").to_string(); self.size.insert(d.clone(), l["size"].as_i64().unwrap_or(0)); blobs.push(d); }
        self.remove_image(name);
        self.by_repo.entry(repo.clone()).or_default().extend(blobs.iter().cloned());
        self.by_image.insert(name.into(), (repo, blobs));
    }
    fn remove_image(&mut self, name: &str) {
        if let Some((repo, _)) = self.by_image.remove(name) { self.recount(&repo); }
    }
    /// A repository's set rebuilt from the images and leases that name it.
    fn recount(&mut self, repo: &str) {
        let mut set = HashSet::new();
        for (r, b) in self.by_image.values().chain(self.by_lease.values()) { if r == repo { set.extend(b.iter().cloned()); } }
        if set.is_empty() { self.by_repo.remove(repo); } else { self.by_repo.insert(repo.into(), set); }
    }
    fn holds(&self, repo: &str, digest: &str) -> bool { self.by_repo.get(repo).map(|s| s.contains(digest)).unwrap_or(false) }
    fn blobs(&self) -> usize { self.size.len() }
    fn entries(&self) -> usize { self.by_repo.values().map(|s| s.len()).sum() }
}

async fn build(ch: &Channel, ns: &str, verbose: bool) -> Result<Index> {
    let t0 = Instant::now();
    let r0 = rss_kb();
    let images = ImagesClient::new(ch.clone()).list(with_namespace!(ListImagesRequest { filters: vec![] }, ns)).await?.into_inner().images;
    let t_list = t0.elapsed();
    use futures::stream::{self, StreamExt};
    let n = images.len();
    let par: usize = std::env::var("PAR").ok().and_then(|v| v.parse().ok()).unwrap_or(32);
    let read: Vec<Result<(String, String, i64, Vec<u8>)>> = stream::iter(images.into_iter()).map(|img| {
        let ch = ch.clone();
        async move {
            let t = img.target.context("no target")?;
            let b = read_blob(&ch, ns, &t.digest).await?;
            Ok((img.name, t.digest, t.size, b))
        }
    }).buffer_unordered(par).collect().await;
    let t_read = t0.elapsed();
    let mut idx = Index::default();
    let mut bytes = 0;
    for r in read {
        let (name, d, size, b) = r?;
        bytes += b.len();
        let man: Value = serde_json::from_slice(&b)?;
        idx.add_image(&name, &d, size, &man);
    }
    let t_parse = t0.elapsed();
    leases_into(ch, ns, &mut idx).await?;
    if verbose {
        println!("built from {n} image records: list {:?}, read {n} manifests ({:.1} MB) {:?} ({par} at a time), parse and index {:?}; {} repositories, {} distinct blobs, {} repository-blob entries; RSS +{} kB ({} kB in all)",
            t_list, bytes as f64 / 1e6, t_read - t_list, t_parse - t_read, idx.by_repo.len(), idx.blobs(), idx.entries(), rss_kb().saturating_sub(r0), rss_kb());
    }
    Ok(idx)
}

/// Leases that carry a repository label: their content belongs to that
/// repository until a manifest names it or the lease ends.
async fn leases_into(ch: &Channel, ns: &str, idx: &mut Index) -> Result<()> {
    let leases = LeasesClient::new(ch.clone()).list(with_namespace!(LeaseList { filters: vec![format!("labels.\"{REPO_LABEL}\"")] }, ns)).await?.into_inner().leases;
    for l in leases {
        let repo = l.labels.get(REPO_LABEL).cloned().unwrap_or_default();
        let res = LeasesClient::new(ch.clone()).list_resources(with_namespace!(client::services::v1::ListResourcesRequest { id: l.id.clone() }, ns)).await?.into_inner().resources;
        let blobs: Vec<String> = res.into_iter().filter(|r| r.r#type == "content").map(|r| r.id).collect();
        for b in &blobs {
            if let Ok(i) = ContentClient::new(ch.clone()).info(with_namespace!(client::services::v1::InfoRequest { digest: b.clone() }, ns)).await {
                if let Some(i) = i.into_inner().info { idx.size.insert(b.clone(), i.size); }
            }
        }
        idx.by_lease.insert(l.id.clone(), (repo.clone(), blobs));
        idx.recount(&repo);
    }
    Ok(())
}

async fn watch(ns: &str) -> Result<()> {
    loop {
        let ch = match client::connect(SOCK).await { Ok(c) => c, Err(e) => { println!("{:.3} connect: {e}; retrying", now_s()); tokio::time::sleep(Duration::from_millis(500)).await; continue } };
        // The subscription in a task of its own: containerd answers a Subscribe
        // only with its first event, so a caller that awaited it before
        // building would wait for something to change. The request is sent
        // first; the build starts once it is on its way, and events queue
        // until the index is built.
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let ch2 = ch.clone(); let ns2 = ns.to_string();
        tokio::spawn(async move {
            let sub = EventsClient::new(ch2).subscribe(Request::new(SubscribeRequest { filters: vec![format!("namespace=={ns2},topic~=/images/")] })).await;
            let mut s = match sub { Ok(s) => s.into_inner(), Err(e) => { let _ = tx.send(Err(e.code())); return } };
            loop {
                match s.message().await {
                    Ok(Some(e)) => { if tx.send(Ok(e)).is_err() { return } }
                    Ok(None) => { let _ = tx.send(Err(tonic::Code::Unavailable)); return }
                    Err(e) => { let _ = tx.send(Err(e.code())); return }
                }
            }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        let mut idx = match build(&ch, ns, true).await { Ok(i) => i, Err(e) => { println!("build: {e}"); tokio::time::sleep(Duration::from_millis(500)).await; continue } };
        println!("{:.3} watching (index: {} repositories, {} entries)", now_s(), idx.by_repo.len(), idx.entries());
        loop {
            match rx.recv().await {
                Some(Ok(e)) => {
                    let ts = e.timestamp.map(|t| t.seconds as f64 + t.nanos as f64 / 1e9).unwrap_or(0.0);
                    let any = e.event.unwrap_or_default();
                    let name = match e.topic.as_str() {
                        "/images/create" => client::services::v1::ImageCreate::decode(any.value.as_slice()).map(|x| x.name).unwrap_or_default(),
                        "/images/update" => client::services::v1::ImageUpdate::decode(any.value.as_slice()).map(|x| x.name).unwrap_or_default(),
                        "/images/delete" => client::services::v1::ImageDelete::decode(any.value.as_slice()).map(|x| x.name).unwrap_or_default(),
                        _ => continue,
                    };
                    if e.topic == "/images/delete" {
                        idx.remove_image(&name);
                    } else if let Ok(r) = ImagesClient::new(ch.clone()).get(with_namespace!(GetImageRequest { name: name.clone() }, ns)).await {
                        if let Some(t) = r.into_inner().image.and_then(|i| i.target) {
                            if let Ok(b) = read_blob(&ch, ns, &t.digest).await { if let Ok(m) = serde_json::from_slice::<Value>(&b) { idx.add_image(&name, &t.digest, t.size, &m); } }
                        }
                    }
                    let repo = repo_of(&name);
                    println!("{:.3} {} {name}: applied {:.1} ms after containerd stamped it; {} records in the index, {repo} holds {} blobs", now_s(), e.topic, (now_s() - ts) * 1e3, idx.by_image.len(), idx.by_repo.get(&repo).map(|s| s.len()).unwrap_or(0));
                }
                Some(Err(code)) => { println!("{:.3} event stream broke ({code:?}); reconnecting and rebuilding", now_s()); break; }
                None => break,
            }
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let a: Vec<String> = std::env::args().collect();
    let ns = a.get(2).cloned().unwrap_or_else(|| "reg34".into());
    if a[1] == "watch" { return watch(&ns).await; }
    let ch = client::connect(SOCK).await.context("connect")?;
    match a[1].as_str() {
        "seed" => seed(&ch, &ns, a[3].parse()?, a[4].parse()?).await?,
        "index" => { let idx = build(&ch, &ns, true).await?; std::hint::black_box(idx); }
        "lease" => {
            let (repo, secs) = (a[3].clone(), a[4].parse::<i64>()?);
            let exp = std::process::Command::new("date").args(["-u", "-d", &format!("+{secs} seconds"), "+%Y-%m-%dT%H:%M:%SZ"]).output()?;
            let exp = String::from_utf8_lossy(&exp.stdout).trim().to_string();
            let id = format!("upload-{}-{}", repo.replace('/', "_"), std::process::id());
            let labels = HashMap::from([(REPO_LABEL.to_string(), repo.clone()), ("containerd.io/gc.expire".to_string(), exp.clone())]);
            LeasesClient::new(ch.clone()).create(with_namespace!(LeaseCreate { id: id.clone(), labels }, &ns)).await?;
            let digest = if let Some(d) = a.get(5) {
                // a cross-repository mount: a blob already in the store, put under this lease
                LeasesClient::new(ch.clone()).add_resource(with_namespace!(AddResourceRequest { id: id.clone(), resource: Some(Resource { id: d.clone(), r#type: "content".into() }) }, &ns)).await?;
                d.clone()
            } else {
                let data: Vec<u8> = (0..(4 << 20)).map(|i: u32| (i.wrapping_mul(2654435761) >> 24) as u8).chain(std::process::id().to_be_bytes()).collect();
                write_blob(&ch, &ns, &id, &data, HashMap::new()).await?
            };
            println!("lease {id} (repository {repo}, expires {exp}) holds {digest}");
        }
        "partial" => {
            // an upload in flight: written under a repository's lease, not committed
            let repo = a[3].clone();
            let id = format!("upload-{}-partial", repo.replace('/', "_"));
            let labels = HashMap::from([(REPO_LABEL.to_string(), repo.clone())]);
            let _ = LeasesClient::new(ch.clone()).create(with_namespace!(LeaseCreate { id: id.clone(), labels }, &ns)).await;
            let data = vec![7u8; 2 << 20];
            let v = vec![WriteContentRequest { action: WriteAction::Write as i32, r#ref: id.clone(), total: 8 << 20, offset: 0, data, ..Default::default() }];
            let mut req = Request::new(tokio_stream::iter(v));
            req.metadata_mut().insert("containerd-namespace", ns.parse()?);
            req.metadata_mut().insert("containerd-lease", id.parse()?);
            let mut s = ContentClient::new(ch.clone()).write(req).await?.into_inner();
            while s.message().await?.is_some() {}
            println!("upload {id}: 2 MiB of 8 written, not committed");
        }
        "leases" => {
            let ls = LeasesClient::new(ch.clone()).list(with_namespace!(LeaseList { filters: vec![] }, &ns)).await?.into_inner().leases;
            for l in ls {
                let res = LeasesClient::new(ch.clone()).list_resources(with_namespace!(client::services::v1::ListResourcesRequest { id: l.id.clone() }, &ns)).await?.into_inner().resources;
                println!("lease {}: repository {:?}, expires {:?}, {} resources {:?}", l.id, l.labels.get(REPO_LABEL), l.labels.get("containerd.io/gc.expire"), res.len(), res.iter().map(|r| format!("{}:{}", r.r#type, &r.id[..19.min(r.id.len())])).collect::<Vec<_>>());
            }
        }
        "dlcheck" => {
            let (d, n) = (a[3].clone(), a[4].parse::<usize>()?);
            let idx = build(&ch, &ns, false).await?;
            let repo = idx.by_repo.iter().find(|(_, s)| s.contains(&d)).map(|(r, _)| r.clone()).unwrap_or_default();
            for with in [false, true, false, true] {
                let t = Instant::now();
                let mut bytes = 0;
                for _ in 0..n {
                    if with && !idx.holds(&repo, &d) { anyhow::bail!("not held"); }
                    bytes += read_blob(&ch, &ns, &d).await?.len();
                }
                println!("{n} downloads of {} bytes {}: {:.3} ms each", bytes / n, if with { "with the membership check" } else { "with no check        " }, t.elapsed().as_secs_f64() * 1e3 / n as f64);
            }
            let t = Instant::now();
            let mut hits = 0;
            for _ in 0..1_000_000 { if idx.holds(&repo, &d) { hits += 1; } }
            println!("the check alone: {:.0} ns ({hits} hits)", t.elapsed().as_secs_f64() * 1e9 / 1e6);
        }
        "counts" => {
            let idx = build(&ch, &ns, false).await?;
            let mut total_by_repo: i64 = 0;
            let mut v: Vec<(String, i64, usize)> = idx.by_repo.iter().map(|(r, s)| (r.clone(), s.iter().map(|d| idx.size.get(d).copied().unwrap_or(0)).sum(), s.len())).collect();
            v.sort();
            for (_, b, _) in &v { total_by_repo += b; }
            let distinct: i64 = idx.size.values().sum();
            for (r, b, n) in v.iter().take(3) { println!("  {r}: {n} blobs, {:.1} MB", *b as f64 / 1e6); }
            println!("sum of the repositories' counts {:.1} GB; distinct blobs {:.1} GB (a blob several repositories hold counts in each)", total_by_repo as f64 / 1e9, distinct as f64 / 1e9);
            let st = ContentClient::new(ch.clone()).list_statuses(with_namespace!(client::services::v1::ListStatusesRequest { filters: vec![] }, &ns)).await?.into_inner().statuses;
            for s in st { println!("  an upload in flight (ingest {}): {} of {} bytes written, in no repository's count", s.r#ref, s.offset, s.total); }
        }
        _ => anyhow::bail!("unknown command"),
    }
    Ok(())
}

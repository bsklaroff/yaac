//! Request 12: does a push on the node program's one thread hold up its
//! API? `serve` answers each line on a unix socket with a pod listing
//! (containerd ListContainers + ListTasks, as Pamir's list would), and with
//! PUSH=<file> also streams that file into containerd's content store under
//! a lease, 1 MiB at a time, as the registry would a blob. THREADS=1 runs
//! everything on one thread (tokio current_thread); THREADS=2 puts the push
//! on a second thread with a runtime of its own. `client` sends a request
//! every 5 ms and prints latency percentiles.
//! usage: nodeapi serve <sock> | nodeapi client <sock> <count>
use client::services::v1::{containers_client::ContainersClient, content_client::ContentClient, leases_client::LeasesClient, tasks_client::TasksClient,
    CreateRequest as LeaseCreate, DeleteRequest as LeaseDelete, ListContainersRequest, ListTasksRequest, WriteAction, WriteContentRequest};
use client::with_namespace;
use containerd_client as client;
use std::collections::HashMap;
use std::io::Read;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
use tonic::Request;

async fn push(file: String) {
    let ch = client::connect("/run/containerd/containerd.sock").await.unwrap();
    let ns = "ns1";
    let lid = format!("r12-{}", std::process::id());
    LeasesClient::new(ch.clone()).create(with_namespace!(LeaseCreate { id: lid.clone(), labels: HashMap::new() }, ns)).await.unwrap();
    let total = std::fs::metadata(&file).unwrap().len() as i64;
    let (tx, rx) = tokio::sync::mpsc::channel::<WriteContentRequest>(4);
    let r = format!("r12-upload-{}", std::process::id());
    let t0 = std::time::Instant::now();
    let reader = tokio::spawn({
        let r = r.clone();
        async move {
            let mut f = std::fs::File::open(&file).unwrap();
            let mut buf = vec![0u8; 1 << 20];
            let mut off = 0i64;
            let _ = tx.send(WriteContentRequest { action: WriteAction::Stat as i32, r#ref: r.clone(), ..Default::default() }).await;
            loop {
                let n = f.read(&mut buf).unwrap();
                if n == 0 { break; }
                if tx.send(WriteContentRequest { action: WriteAction::Write as i32, r#ref: r.clone(), offset: off, total, data: buf[..n].to_vec(), ..Default::default() }).await.is_err() { return; }
                off += n as i64;
            }
            let _ = tx.send(WriteContentRequest { action: WriteAction::Commit as i32, r#ref: r.clone(), total, offset: off, ..Default::default() }).await;
        }
    });
    let mut req = Request::new(tokio_stream::wrappers::ReceiverStream::new(rx));
    req.metadata_mut().insert("containerd-namespace", ns.parse().unwrap());
    req.metadata_mut().insert("containerd-lease", lid.parse().unwrap());
    let mut resp = ContentClient::new(ch.clone()).write(req).await.unwrap().into_inner();
    while let Ok(Some(_)) = resp.message().await {}
    let _ = reader.await;
    eprintln!("push: {} MB in {:.2} s", total >> 20, t0.elapsed().as_secs_f64());
    LeasesClient::new(ch).delete(with_namespace!(LeaseDelete { id: lid, sync: false }, ns)).await.unwrap();
}

async fn serve(sock: String) {
    let ch = client::connect("/run/containerd/containerd.sock").await.unwrap();
    let _ = std::fs::remove_file(&sock);
    let l = tokio::net::UnixListener::bind(&sock).unwrap();
    loop {
        let (c, _) = l.accept().await.unwrap();
        let ch = ch.clone();
        tokio::spawn(async move {
            let (r, mut w) = c.into_split();
            let mut lines = tokio::io::BufReader::new(r).lines();
            while let Ok(Some(_)) = lines.next_line().await {
                let cs = ContainersClient::new(ch.clone()).list(with_namespace!(ListContainersRequest { filters: vec![] }, "ns1")).await.unwrap().into_inner().containers.len();
                let ts = TasksClient::new(ch.clone()).list(with_namespace!(ListTasksRequest { filter: String::new() }, "ns1")).await.unwrap().into_inner().tasks.len();
                if w.write_all(format!("{cs} {ts}\n").as_bytes()).await.is_err() { return; }
            }
        });
    }
}

fn main() {
    let a: Vec<String> = std::env::args().collect();
    if a[1] == "client" {
        let n: usize = a[3].parse().unwrap();
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let c = tokio::net::UnixStream::connect(&a[2]).await.unwrap();
            let (r, mut w) = c.into_split();
            let mut lines = tokio::io::BufReader::new(r).lines();
            let mut lat = Vec::with_capacity(n);
            for _ in 0..n {
                let t = std::time::Instant::now();
                w.write_all(b"ls\n").await.unwrap();
                lines.next_line().await.unwrap();
                lat.push(t.elapsed().as_micros() as u64);
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            lat.sort();
            let q = |p: f64| lat[((lat.len() - 1) as f64 * p) as usize];
            println!("{n} listings: median {} us, p90 {}, p99 {}, max {}", q(0.5), q(0.9), q(0.99), lat[lat.len() - 1]);
        });
        return;
    }
    let sock = a[2].clone();
    let threads = std::env::var("THREADS").ok().and_then(|v| v.parse().ok()).unwrap_or(1);
    let push_file = std::env::var("PUSH").ok();
    if threads >= 2 {
        if let Some(f) = push_file.clone() {
            std::thread::spawn(move || {
                tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(push(f));
            });
        }
    }
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    rt.block_on(async move {
        if threads < 2 {
            if let Some(f) = push_file { tokio::spawn(push(f)); }
        }
        serve(sock).await;
    });
}

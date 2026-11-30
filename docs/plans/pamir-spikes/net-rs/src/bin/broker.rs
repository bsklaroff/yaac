//! Spike 2's reference broker: reads the relay's stamp and either answers
//! with what it was told (`echo` mode) or connects to the destination and
//! splices (`splice` mode, for throughput: dst is taken literally), or holds
//! the connection open, reading and discarding, with no pipe (`hold` mode),
//! holds it without reading at all (`stall`), or checks the bytes against
//! the sender's seeded pattern (`verify`; with SLOW=1 every third connection
//! is read slowly) and answers `ok <id> <bytes>` or `BAD <id> at <offset>`.
use pamir_net_spike::*;
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpStream, UnixListener};

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::io::Result<()> {
    let a: Vec<String> = std::env::args().collect();
    let _ = std::fs::remove_file(&a[1]);
    let l = UnixListener::bind(&a[1])?;
    let mode = a.get(2).cloned().unwrap_or_else(|| "echo".into());
    loop {
        let (mut c, _) = l.accept().await?;
        let mode = mode.clone();
        tokio::spawn(async move {
            let Ok(h) = read_header(&mut c).await else { return };
            let s = |t| h.tlv(t).map(|v| String::from_utf8_lossy(v).to_string()).unwrap_or_default();
            if mode == "stall" {
                tokio::time::sleep(std::time::Duration::from_secs(86400)).await;
                drop(c);
                return;
            }
            if mode == "verify" {
                use tokio::io::AsyncReadExt;
                let mut hdr = [0u8; 16];
                if c.read_exact(&mut hdr).await.is_err() { return; }
                let id = u64::from_be_bytes(hdr[0..8].try_into().unwrap());
                let mut x = (id + 1).wrapping_mul(0x9E3779B97F4A7C15);
                let (mut word, mut have) = ([0u8; 8], 8usize);
                let slow = std::env::var("SLOW").is_ok() && id % 3 == 0;
                let mut buf = vec![0u8; if slow { 4096 } else { 65536 }];
                let mut off: u64 = 0;
                loop {
                    let n = match c.read(&mut buf).await { Ok(0) | Err(_) => break, Ok(n) => n };
                    for &byte in &buf[..n] {
                        if have == 8 {
                            x ^= x >> 12; x ^= x << 25; x ^= x >> 27;
                            word = x.wrapping_mul(0x2545F4914F6CDD1D).to_le_bytes();
                            have = 0;
                        }
                        if byte != word[have] {
                            let line = format!("BAD {id} at {off}\n");
                            eprint!("{line}");
                            let _ = c.write_all(line.as_bytes()).await;
                            return;
                        }
                        have += 1;
                        off += 1;
                    }
                    if slow { tokio::time::sleep(std::time::Duration::from_millis(2)).await; }
                }
                let _ = c.write_all(format!("ok {id} {off}\n").as_bytes()).await;
                return;
            }
            if mode == "hold" {
                let _ = tokio::io::copy(&mut c, &mut tokio::io::sink()).await;
                return;
            }
            if mode == "echo" {
                let line = format!("broker: pod={} ns={} dst={:?} name={}\n", s(TLV_POD), s(TLV_NS), h.dst, s(TLV_NAME));
                eprint!("{line}");
                let _ = c.write_all(line.as_bytes()).await;
                // then hold the connection until the client closes it
                let _ = tokio::io::copy(&mut c, &mut tokio::io::sink()).await;
                return;
            }
            let Some(dst) = h.dst else { return };
            let target = std::env::var("BROKER_TARGET").unwrap_or_else(|_| dst.to_string());
            let Ok(u) = TcpStream::connect(target).await else { return };
            let _ = join(c, u).await;
        });
    }
}

//! Spike 9: what it costs the node program to notice that the host's
//! nftables table changed, over netlink with no library:
//!   nftcheck gen <n>              read the ruleset generation (NFT_MSG_GETGEN) n times
//!   nftcheck monitor [rcvbuf] [stop-ms]   subscribe to nftables change events and
//!                                 print each with a timestamp; with a small receive
//!                                 buffer and a pause before reading, show whether lost
//!                                 events are reported (ENOBUFS)
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const NETLINK_NETFILTER: i32 = 12;
const NFNL_SUBSYS_NFTABLES: u16 = 10;
const NFT_MSG_GETGEN: u16 = 16;
const NFNLGRP_NFTABLES: u32 = 7;

fn sock() -> i32 {
    let fd = unsafe { libc::socket(libc::AF_NETLINK, libc::SOCK_RAW | libc::SOCK_CLOEXEC, NETLINK_NETFILTER) };
    assert!(fd >= 0, "socket: {}", std::io::Error::last_os_error());
    fd
}

/// One GETGEN round trip; returns the generation id.
fn gen(fd: i32, seq: u32) -> u32 {
    let mut m = [0u8; 20];
    m[0..4].copy_from_slice(&20u32.to_ne_bytes());
    m[4..6].copy_from_slice(&((NFNL_SUBSYS_NFTABLES << 8) | NFT_MSG_GETGEN).to_ne_bytes());
    m[6..8].copy_from_slice(&(libc::NLM_F_REQUEST as u16).to_ne_bytes());
    m[8..12].copy_from_slice(&seq.to_ne_bytes());
    // nfgenmsg: family AF_UNSPEC, version 0, res_id 0
    unsafe { libc::send(fd, m.as_ptr() as *const _, m.len(), 0) };
    let mut buf = [0u8; 8192];
    let n = unsafe { libc::recv(fd, buf.as_mut_ptr() as *mut _, buf.len(), 0) };
    assert!(n > 20, "recv: {}", std::io::Error::last_os_error());
    // attributes after nlmsghdr(16) + nfgenmsg(4): NFTA_GEN_ID = 1, u32 big-endian
    let mut off = 20;
    while off + 4 <= n as usize {
        let len = u16::from_ne_bytes([buf[off], buf[off + 1]]) as usize;
        let typ = u16::from_ne_bytes([buf[off + 2], buf[off + 3]]) & 0x7fff;
        if typ == 1 && len >= 8 {
            return u32::from_be_bytes([buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]]);
        }
        if len < 4 {
            break;
        }
        off += (len + 3) & !3;
    }
    panic!("no NFTA_GEN_ID in reply");
}

fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs_f64() * 1000.0
}

fn main() {
    let a: Vec<String> = std::env::args().collect();
    match a[1].as_str() {
        "gen" => {
            let n: u32 = a[2].parse().unwrap();
            let fd = sock();
            let mut ru0: libc::rusage = unsafe { std::mem::zeroed() };
            unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut ru0) };
            let t = Instant::now();
            let mut g = 0;
            for i in 0..n {
                g = gen(fd, i + 1);
            }
            let wall = t.elapsed();
            let mut ru1: libc::rusage = unsafe { std::mem::zeroed() };
            unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut ru1) };
            let cpu_us = |r: &libc::rusage| (r.ru_utime.tv_sec * 1_000_000 + r.ru_utime.tv_usec + r.ru_stime.tv_sec * 1_000_000 + r.ru_stime.tv_usec) as f64;
            println!("genid {g}; {n} reads: {:.1} us wall, {:.1} us CPU each", wall.as_micros() as f64 / n as f64, (cpu_us(&ru1) - cpu_us(&ru0)) / n as f64);
        }
        "monitor" => {
            let fd = sock();
            if let Some(b) = a.get(2) {
                let sz: i32 = b.parse().unwrap();
                unsafe { libc::setsockopt(fd, libc::SOL_SOCKET, libc::SO_RCVBUF, &sz as *const _ as *const _, 4) };
            }
            let mut sa: libc::sockaddr_nl = unsafe { std::mem::zeroed() };
            sa.nl_family = libc::AF_NETLINK as u16;
            let rb = unsafe { libc::bind(fd, &sa as *const _ as *const _, std::mem::size_of::<libc::sockaddr_nl>() as u32) };
            let g = NFNLGRP_NFTABLES;
            let rs = unsafe { libc::setsockopt(fd, libc::SOL_NETLINK, libc::NETLINK_ADD_MEMBERSHIP, &g as *const _ as *const _, 4) };
            if rb != 0 || rs != 0 {
                println!("bind {rb} membership {rs}: {}", std::io::Error::last_os_error());
            }
            println!("{:.1} subscribed", now_ms());
            if let Some(ms) = a.get(3) {
                std::thread::sleep(std::time::Duration::from_millis(ms.parse().unwrap()));
                println!("{:.1} reading after pause", now_ms());
            }
            let mut buf = vec![0u8; 65536];
            let mut count = 0u64;
            loop {
                let n = unsafe { libc::recv(fd, buf.as_mut_ptr() as *mut _, buf.len(), 0) };
                if n < 0 {
                    let e = std::io::Error::last_os_error();
                    println!("{:.1} recv error after {count} messages: {e} (events were lost: resync)", now_ms());
                    continue;
                }
                let mut off = 0;
                while off + 16 <= n as usize {
                    let len = u32::from_ne_bytes(buf[off..off + 4].try_into().unwrap()) as usize;
                    let typ = u16::from_ne_bytes([buf[off + 4], buf[off + 5]]);
                    count += 1;
                    if count <= 5 || count % 1000 == 0 {
                        println!("{:.1} event #{count} subsys {} msg {}", now_ms(), typ >> 8, typ & 0xff);
                    }
                    if len < 16 { break; }
                    off += (len + 3) & !3;
                }
            }
        }
        _ => panic!("usage"),
    }
}

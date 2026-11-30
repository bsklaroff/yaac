//! Request spike 1: keep the floor's `nodeaddrs` set equal to the host's
//! IPv4 addresses, as the plan says the node program does. Subscribes to
//! RTM_NEWADDR/RTM_DELADDR (socket bound first), then dumps the addresses
//! and replaces the set in one nft transaction; adds or removes one element
//! per notification; on ENOBUFS dumps and replaces again.
//! Before that re-read it discards every notification still queued: they
//! predate the loss, and replaying one after the dump (a delete whose later
//! re-add was lost, say) would undo the dump. NO_DRAIN=1 skips the discard,
//! to show the hole it closes.
//! usage: addrwatch <floor-netns-path> [rcvbuf] [pause-ms-before-first-read]
use std::collections::BTreeSet;
use std::io::Write;
use std::net::Ipv4Addr;
use std::process::{Command, Stdio};

const RTM_NEWADDR: u16 = 20;
const RTM_DELADDR: u16 = 21;
const RTM_GETADDR: u16 = 22;
const RTMGRP_IPV4_IFADDR: u32 = 0x10;

fn nl_socket(groups: u32) -> i32 {
    let fd = unsafe { libc::socket(libc::AF_NETLINK, libc::SOCK_RAW | libc::SOCK_CLOEXEC, libc::NETLINK_ROUTE) };
    let mut sa: libc::sockaddr_nl = unsafe { std::mem::zeroed() };
    sa.nl_family = libc::AF_NETLINK as u16;
    sa.nl_groups = groups;
    let r = unsafe { libc::bind(fd, &sa as *const _ as *const _, std::mem::size_of::<libc::sockaddr_nl>() as u32) };
    assert!(r == 0, "bind: {}", std::io::Error::last_os_error());
    fd
}

/// Parse a buffer of netlink messages into (type, address) for IPv4 addresses.
fn parse(buf: &[u8]) -> (Vec<(u16, Ipv4Addr)>, bool) {
    let (mut out, mut done, mut off) = (Vec::new(), false, 0);
    while off + 16 <= buf.len() {
        let len = u32::from_ne_bytes(buf[off..off + 4].try_into().unwrap()) as usize;
        let typ = u16::from_ne_bytes([buf[off + 4], buf[off + 5]]);
        if len < 16 || off + len > buf.len() { break; }
        if typ == libc::NLMSG_DONE as u16 { done = true; }
        if (typ == RTM_NEWADDR || typ == RTM_DELADDR) && buf[off + 16] == libc::AF_INET as u8 {
            let mut a = off + 16 + 8; // ifaddrmsg
            let mut local = None;
            let mut addr = None;
            while a + 4 <= off + len {
                let alen = u16::from_ne_bytes([buf[a], buf[a + 1]]) as usize;
                let atyp = u16::from_ne_bytes([buf[a + 2], buf[a + 3]]);
                if alen < 4 { break; }
                if alen >= 8 {
                    let ip = Ipv4Addr::new(buf[a + 4], buf[a + 5], buf[a + 6], buf[a + 7]);
                    if atyp == 2 { local = Some(ip) } else if atyp == 1 { addr = Some(ip) }
                }
                a += (alen + 3) & !3;
            }
            if let Some(ip) = local.or(addr) { out.push((typ, ip)); }
        }
        off += (len + 3) & !3;
    }
    (out, done)
}

fn dump() -> BTreeSet<Ipv4Addr> {
    let fd = nl_socket(0);
    let mut m = [0u8; 24];
    m[0..4].copy_from_slice(&24u32.to_ne_bytes());
    m[4..6].copy_from_slice(&RTM_GETADDR.to_ne_bytes());
    m[6..8].copy_from_slice(&((libc::NLM_F_REQUEST | libc::NLM_F_DUMP) as u16).to_ne_bytes());
    m[8..12].copy_from_slice(&1u32.to_ne_bytes());
    m[16] = libc::AF_INET as u8;
    unsafe { libc::send(fd, m.as_ptr() as *const _, m.len(), 0) };
    let mut set = BTreeSet::new();
    let mut buf = vec![0u8; 65536];
    loop {
        let n = unsafe { libc::recv(fd, buf.as_mut_ptr() as *mut _, buf.len(), 0) };
        if n <= 0 { break; }
        let (msgs, done) = parse(&buf[..n as usize]);
        set.extend(msgs.into_iter().filter(|(t, _)| *t == RTM_NEWADDR).map(|(_, ip)| ip));
        if done { break; }
    }
    unsafe { libc::close(fd) };
    set
}

fn nft(netns: &str, script: &str) {
    let mut c = Command::new("nsenter").args([&format!("--net={netns}"), "nft", "-f", "-"]).stdin(Stdio::piped()).spawn().unwrap();
    c.stdin.take().unwrap().write_all(script.as_bytes()).unwrap();
    let st = c.wait().unwrap();
    if !st.success() { eprintln!("nft failed: {script}"); }
}

fn replace(netns: &str, set: &BTreeSet<Ipv4Addr>) {
    let elems: Vec<String> = set.iter().map(|ip| ip.to_string()).collect();
    let mut s = "flush set inet pamir nodeaddrs\n".to_string();
    if !elems.is_empty() { s += &format!("add element inet pamir nodeaddrs {{ {} }}\n", elems.join(", ")); }
    nft(netns, &s);
}

fn ts() -> f64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs_f64() }

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let netns = a[1].clone();
    let fd = nl_socket(RTMGRP_IPV4_IFADDR);
    if let Some(b) = a.get(2) {
        let sz: i32 = b.parse().unwrap();
        unsafe { libc::setsockopt(fd, libc::SOL_SOCKET, libc::SO_RCVBUF, &sz as *const _ as *const _, 4) };
    }
    let mut set = dump();
    replace(&netns, &set);
    println!("{:.3} initial: {} addresses: {:?}", ts(), set.len(), set);
    if let Some(ms) = a.get(3) {
        std::thread::sleep(std::time::Duration::from_millis(ms.parse().unwrap()));
        println!("{:.3} reading after pause", ts());
    }
    let mut buf = vec![0u8; 65536];
    loop {
        let n = unsafe { libc::recv(fd, buf.as_mut_ptr() as *mut _, buf.len(), 0) };
        if n < 0 {
            let e = std::io::Error::last_os_error();
            let mut dropped = 0;
            if std::env::var("NO_DRAIN").is_err() {
                loop {
                    let m = unsafe { libc::recv(fd, buf.as_mut_ptr() as *mut _, buf.len(), libc::MSG_DONTWAIT) };
                    if m < 0 { break; }
                    dropped += 1;
                }
            }
            println!("{:.3} discarded {dropped} queued reads", ts());
            set = dump();
            replace(&netns, &set);
            println!("{:.3} recv: {e}: re-read all, {} addresses", ts(), set.len());
            continue;
        }
        for (t, ip) in parse(&buf[..n as usize]).0 {
            if t == RTM_NEWADDR && set.insert(ip) {
                nft(&netns, &format!("add element inet pamir nodeaddrs {{ {ip} }}\n"));
                println!("{:.3} added {ip}", ts());
            } else if t == RTM_DELADDR && set.remove(&ip) {
                nft(&netns, &format!("delete element inet pamir nodeaddrs {{ {ip} }}\n"));
                println!("{:.3} removed {ip}", ts());
            }
        }
    }
}

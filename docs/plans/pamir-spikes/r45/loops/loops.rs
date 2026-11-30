// Spike 45, part 6: what a pod can do to the relay in a loop, for <secs>.
//   loops rename <dir> <secs>   rename two names back and forth in <dir>
//   loops connect <sock> <secs> connect to a socket and close, over and over
use std::time::{Duration, Instant};
fn main() {
    let a: Vec<String> = std::env::args().collect();
    let end = Instant::now() + Duration::from_secs(a[3].parse().unwrap());
    let mut n = 0u64;
    match a[1].as_str() {
        "rename" => {
            let (x, y) = (format!("{}/a", a[2]), format!("{}/b", a[2]));
            std::fs::write(&x, b"").unwrap();
            while Instant::now() < end { let _ = std::fs::rename(&x, &y); let _ = std::fs::rename(&y, &x); n += 2; }
            println!("{n} renames");
        }
        _ => {
            let mut ok = 0u64;
            while Instant::now() < end { if std::os::unix::net::UnixStream::connect(&a[2]).is_ok() { ok += 1; } n += 1; }
            println!("{n} connects, {ok} accepted");
        }
    }
}

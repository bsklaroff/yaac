#!/usr/bin/env python3
"""Spike 40: a stand-in for pamird's route follower, run in the host's netns.

At start it dumps every routing table (RTM_GETROUTE, table unspecified), then
follows RTM_NEWROUTE and RTM_DELROUTE. An uplink is any device with a default
route (or both halves of OpenVPN's def1 pair, 0/1 and 128/1) in any table, or
an operator's list (UPLINKS=wan0,...). Every unicast route whose device is not
an uplink, the pods' own range and the floor's link excepted, goes into the
floor's `tunneled` set (collapsed, applied as a diff, one nft transaction).
The host table's `uplinks` set (for the second layer) is kept too.
On ENOBUFS it drops what is still queued and reads every table again.
SIGUSR1 prints its counters; it logs each change it applies.
  env: FLOOR=f4 (the floor's netns name), UPLINKS=..., RCVBUF=<bytes>, PODS=10.250.0.0/16
"""
import ipaddress, os, signal, socket, struct, subprocess, sys, time
NETLINK_ROUTE, RTMGRP_IPV4_ROUTE = 0, 0x40
RTM_NEWROUTE, RTM_DELROUTE, RTM_GETROUTE = 24, 25, 26
NLM_F_REQUEST, NLM_F_DUMP = 1, 0x300
NLMSG_DONE, NLMSG_ERROR = 3, 2
RTA_DST, RTA_OIF, RTA_PRIORITY, RTA_MULTIPATH, RTA_TABLE = 1, 4, 6, 9, 15
RTN_UNICAST = 1
FLOOR = os.environ.get("FLOOR", "f4")
PODS = ipaddress.ip_network(os.environ.get("PODS", "10.250.0.0/16"))
PINNED = [u for u in os.environ.get("UPLINKS", "").split(",") if u]
st = {"messages": 0, "route_msgs": 0, "applies": 0, "set_adds": 0, "set_dels": 0, "enobufs": 0, "dumps": 0}
routes = {}          # (table, dst, len, prio) -> set of oifs
current = set()      # what the floor's set holds (collapsed prefixes, as strings)
current_up = set()
def log(m): print(f"{time.strftime('%H:%M:%S')} {m}", flush=True)
signal.signal(signal.SIGUSR1, lambda *_: log(f"counters {st}; set {len(current)} prefixes; uplinks {sorted(current_up)}"))

def attrs(b):
    out, i = {}, 0
    while i + 4 <= len(b):
        ln, ty = struct.unpack_from("HH", b, i)
        if ln < 4: break
        out[ty & 0x7fff] = b[i + 4:i + ln]; i += (ln + 3) & ~3
    return out

def oifs_of(a):
    if RTA_OIF in a: return {struct.unpack("I", a[RTA_OIF])[0]}
    o, b, i = set(), a.get(RTA_MULTIPATH, b""), 0
    while i + 8 <= len(b):
        ln, fl, hops, idx = struct.unpack_from("HBBi", b, i); o.add(idx); i += (ln + 3) & ~3
    return o

def handle(ty, body):
    fam, dlen, slen, tos, table, proto, scope, rtype, flags = struct.unpack_from("BBBBBBBBI", body)
    if fam != socket.AF_INET or rtype != RTN_UNICAST: return False
    a = attrs(body[12:])
    table = struct.unpack("I", a[RTA_TABLE])[0] if RTA_TABLE in a else table
    dst = socket.inet_ntoa(a[RTA_DST]) if RTA_DST in a else "0.0.0.0"
    prio = struct.unpack("I", a[RTA_PRIORITY])[0] if RTA_PRIORITY in a else 0
    key = (table, dst, dlen, tos, prio)
    if ty == RTM_NEWROUTE: routes[key] = oifs_of(a)
    else: routes.pop(key, None)
    return True

def name(i):
    try: return socket.if_indextoname(i)
    except OSError: return f"if{i}"

def compute():
    up = set(PINNED)
    halves = {}
    for (t, dst, l, tos, p), o in routes.items():
        if l == 0: up |= {name(i) for i in o}
        if l == 1 and dst in ("0.0.0.0", "128.0.0.0"): halves.setdefault(dst, set()).update(name(i) for i in o)
    if len(halves) == 2: up |= halves["0.0.0.0"] & halves["128.0.0.0"] or (halves["0.0.0.0"] | halves["128.0.0.0"])
    nets = []
    for (t, dst, l, tos, p), o in routes.items():
        if l == 0 or (l == 1 and dst in ("0.0.0.0", "128.0.0.0") and len(halves) == 2): continue
        names = {name(i) for i in o}
        if not names or names <= up or names == {"pamir0"}: continue
        n = ipaddress.ip_network(f"{dst}/{l}", strict=False)
        if n.subnet_of(PODS) or n.supernet_of(PODS): continue
        nets.append(n)
    return {str(n) for n in ipaddress.collapse_addresses(nets)}, up

def nft(ns, script):
    cmd = ["ip", "netns", "exec", ns, "nft", "-f", "-"] if ns else ["nft", "-f", "-"]
    r = subprocess.run(cmd, input=script.encode(), capture_output=True)
    if r.returncode: log(f"nft ({ns or 'host'}): {r.stderr.decode().strip()[:300]}")

def apply(why):
    global current, current_up
    want, up = compute()
    add, rm = want - current, current - want
    if add or rm:
        s = ""
        if rm: s += "delete element inet pamir tunneled { " + ", ".join(sorted(rm)) + " }\n"
        if add: s += "add element inet pamir tunneled { " + ", ".join(sorted(add)) + " }\n"
        nft(FLOOR, s); st["applies"] += 1; st["set_adds"] += len(add); st["set_dels"] += len(rm)
        log(f"{why}: +{len(add)} -{len(rm)} -> {len(want)} prefixes{(' (+' + ', '.join(sorted(add)[:4]) + ')') if add and len(add) <= 4 else ''}{(' (-' + ', '.join(sorted(rm)[:4]) + ')') if rm and len(rm) <= 4 else ''}")
        current = want
    if up != current_up:
        nft(None, "flush set inet pamir uplinks\n" + ("add element inet pamir uplinks { " + ", ".join(sorted(f'"{u}"' for u in up)) + " }\n" if up else ""))
        log(f"{why}: uplinks now {sorted(up)}"); current_up = up

def dump(s):
    st["dumps"] += 1; routes.clear()
    req = struct.pack("IHHII", 16 + 12, RTM_GETROUTE, NLM_F_REQUEST | NLM_F_DUMP, 1, 0) + struct.pack("BBBBBBBBI", socket.AF_INET, 0, 0, 0, 0, 0, 0, 0, 0)
    s.send(req)
    while True:
        buf = s.recv(1 << 20); i = 0; done = False
        while i + 16 <= len(buf):
            ln, ty, fl, seq, pid = struct.unpack_from("IHHII", buf, i)
            if ty == NLMSG_DONE: done = True; break
            if ty == RTM_NEWROUTE: handle(ty, buf[i + 16:i + ln])
            i += (ln + 3) & ~3
        if done: return

ev = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, NETLINK_ROUTE)
if os.environ.get("RCVBUF"): ev.setsockopt(socket.SOL_SOCKET, 33, int(os.environ["RCVBUF"]))  # SO_RCVBUFFORCE
ev.bind((0, RTMGRP_IPV4_ROUTE))                 # subscribe first, then read every table
q = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, NETLINK_ROUTE); q.bind((0, 0))
dump(q); apply("start")
open("/tmp/routes41.ready", "w").close()
while True:
    try:
        buf = ev.recv(1 << 20)
    except OSError as e:
        if e.errno != 105: raise                    # ENOBUFS: something was lost
        st["enobufs"] += 1; n = 0
        while True:                                  # what is still queued predates the loss
            try: ev.recv(1 << 20, socket.MSG_DONTWAIT); n += 1
            except BlockingIOError: break
        dump(q); apply(f"ENOBUFS (dropped {n} queued reads, read every table again)"); continue
    bufs = [buf]                                     # coalesce: take everything queued, then apply once
    while True:
        try: bufs.append(ev.recv(1 << 20, socket.MSG_DONTWAIT))
        except BlockingIOError: break
        except OSError as e:
            if e.errno == 105: bufs = None; break
            raise
    if bufs is None:
        st["enobufs"] += 1; dump(q); apply("ENOBUFS while draining (read every table again)"); continue
    buf = b"".join(bufs) if False else None
    changed = False
    for buf in bufs:
      i = 0
      while i + 16 <= len(buf):
        ln, ty, fl, seq, pid = struct.unpack_from("IHHII", buf, i)
        st["messages"] += 1
        if ty in (RTM_NEWROUTE, RTM_DELROUTE):
            st["route_msgs"] += 1
            changed |= handle(ty, buf[i + 16:i + ln])
        i += (ln + 3) & ~3
    if changed: apply(f"route change ({len(bufs)} reads)")

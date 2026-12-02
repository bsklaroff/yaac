#!/usr/bin/env python3
"""Spike 33 check: a published port's field (0xE3) with no value.
send4.py <sock> imp|pub-empty|pub-off-empty|pub-text|empty-then-pod
imp:            192.0.0.8:0 -> 192.0.0.8:0, 0xE2 pod (no 0xE3: the field absent)
pub-empty:      192.0.0.8:0 -> 127.0.0.1:8790, 0xE3 empty
pub-off-empty:  203.0.113.9:51234 -> 198.51.100.7:8443, 0xE3 empty
pub-text:       192.0.0.8:0 -> 127.0.0.1:8790, 0xE3 "8790"
empty-then-pod: 192.0.0.8:0 -> 127.0.0.1:8790, 0xE3 empty + 0xE2 pod (a field after the empty one)"""
import socket, struct, sys, ipaddress
SIG = b"\r\n\r\n\x00\r\nQUIT\n"
path, form = sys.argv[1], sys.argv[2]
def tlv(t, v): return struct.pack("!BH", t, len(v)) + v
src = ("192.0.0.8", 0)
if form == "pub-empty": dst, tl = ("127.0.0.1", 8790), tlv(0xE3, b"")
elif form == "pub-off-empty": src, dst, tl = ("203.0.113.9", 51234), ("198.51.100.7", 8443), tlv(0xE3, b"")
elif form == "pub-text": dst, tl = ("127.0.0.1", 8790), tlv(0xE3, b"8790")
elif form == "imp": dst, tl = ("192.0.0.8", 0), tlv(0xE2, b"cli-imp")
elif form == "empty-then-pod": dst, tl = ("127.0.0.1", 8790), tlv(0xE3, b"") + tlv(0xE2, b"after")
body = ipaddress.IPv4Address(src[0]).packed + ipaddress.IPv4Address(dst[0]).packed + struct.pack("!HH", src[1], dst[1]) + tl
s = socket.socket(socket.AF_UNIX); s.settimeout(5); s.connect(path)
s.sendall(SIG + bytes([0x21, 0x11]) + struct.pack("!H", len(body)) + body + b"hello\n"); out = b""
try:
    while not out.endswith(b"\n"):
        b = s.recv(4096)
        if not b: break
        out += b
except Exception as e: out += f" [{e}]".encode()
s.close()
print(f"{form:15} {'passes' if out.startswith(b'echo:') else 'REFUSED ' + repr(out)}")

#!/usr/bin/env python3
"""Spike 33 check: a type for each field, plain values (no subtype byte):
0xE1 the looked-up name, 0xE2 the calling pod's id, 0xE3 a published port,
0xE4 the calling node. send3.py <sock> out|pub|imp|node
out:  192.0.0.8:0 -> 93.184.216.34:443, 0xE2 pod + 0xE1 name
pub:  192.0.0.8:0 -> 127.0.0.1:8790, 0xE3 port
imp:  192.0.0.8:0 -> 192.0.0.8:0, 0xE2 pod
node: 192.0.0.8:0 -> 192.0.0.8:0, 0xE2 pod + 0xE4 node (for completeness)"""
import socket, struct, sys, ipaddress
SIG = b"\r\n\r\n\x00\r\nQUIT\n"
path, form = sys.argv[1], sys.argv[2]
def tlv(t, v): return struct.pack("!BH", t, len(v)) + v
src = ("192.0.0.8", 0)
if form == "out": dst, tl = ("93.184.216.34", 443), tlv(0xE2, b"cli-out") + tlv(0xE1, b"example.com")
elif form == "pub": dst, tl = ("127.0.0.1", 8790), tlv(0xE3, b"web")
elif form == "imp": dst, tl = ("192.0.0.8", 0), tlv(0xE2, b"cli-imp")
else: dst, tl = ("192.0.0.8", 0), tlv(0xE2, b"cli-node") + tlv(0xE4, b"worker-1")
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
print(f"{form:4} {'passes' if out.startswith(b'echo:') else 'REFUSED ' + repr(out)}")

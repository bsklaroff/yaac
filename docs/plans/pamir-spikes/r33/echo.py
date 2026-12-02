"""Spike 33: a unix echo server behind the proxy. echo.py <sock>"""
import socket, os, sys, threading
p = sys.argv[1]
try: os.unlink(p)
except FileNotFoundError: pass
s = socket.socket(socket.AF_UNIX); s.bind(p); os.chmod(p, 0o777); s.listen(16)
def serve(c):
    d = b""
    while not d.endswith(b"\n"):
        b = c.recv(4096)
        if not b: break
        d += b
    c.sendall(b"echo:" + d); c.close()
while True:
    c, _ = s.accept(); threading.Thread(target=serve, args=(c,), daemon=True).start()

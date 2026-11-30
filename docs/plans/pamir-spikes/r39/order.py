#!/usr/bin/env python3
"""Spike 39 (1): on a unix stream socket, the far end writes a reply and closes
with our bytes unread. Do we read the reply before the reset, or can the reset
come first? By read(2) and by splice(2) into a pipe, N trials each, with the
reply written before, or racing, our bytes."""
import os, socket, sys, threading, time
N = int(sys.argv[1]) if len(sys.argv) > 1 else 1000
def trial(use_splice, race):
    a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    reply = b"R" * 200
    def far():
        if not race: time.sleep(0.0005)
        b.sendall(reply); b.close()          # our bytes still unread in b: a reset for a
    t = threading.Thread(target=far); t.start()
    wrote = True
    try: a.sendall(b"Q" * 100)               # our bytes, which the far end never reads
    except BrokenPipeError: wrote = False    # the far end had already closed
    t.join()
    got, err = b"", None
    pr, pw = os.pipe()
    while True:
        try:
            if use_splice:
                n = os.splice(a.fileno(), pw, 65536)
                chunk = os.read(pr, n) if n else b""
            else:
                chunk = a.recv(65536)
        except OSError as e:
            err = e.strerror; break
        if not chunk: err = "EOF"; break
        got += chunk
    a.close(); os.close(pr); os.close(pw)
    return got == reply, (err if wrote else f"(our write EPIPE) {err}")
for use_splice in (False, True):
    for race in (False, True):
        res = [trial(use_splice, race) for _ in range(N)]
        full = sum(1 for ok, _ in res if ok)
        ends = {}
        for _, e in res: ends[e] = ends.get(e, 0) + 1
        print(f"{'splice' if use_splice else 'read  '} {'racing' if race else 'reply first'}: whole reply read in {full} of {N}; then {ends}")

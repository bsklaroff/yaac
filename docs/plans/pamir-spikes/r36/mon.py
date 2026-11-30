#!/usr/bin/env python3
"""Spike 36 part 2: subscribe to nftables' change events (NFNLGRP_NFTABLES), as
`nft monitor` does, and report each message's type, family and table.

  mon.py log OUT          one line per message until SIGTERM
  mon.py cost MODE OUT    MODE=filtered|unfiltered: at each transaction's end
                          (NEWGEN, 15) run `nft list table ip pamir` if the
                          transaction named ip/pamir or held a message that
                          names no table (filtered), or always (unfiltered);
                          on SIGTERM write messages, transactions, execs, CPU.
"""
import os, sys, socket, struct, signal, resource, subprocess, json
NETLINK_NETFILTER, SOL_NETLINK, NETLINK_ADD_MEMBERSHIP, NFNLGRP_NFTABLES = 12, 270, 1, 7
T = {0: 'NEWTABLE', 2: 'DELTABLE', 3: 'NEWCHAIN', 5: 'DELCHAIN', 6: 'NEWRULE', 8: 'DELRULE',
     9: 'NEWSET', 11: 'DELSET', 12: 'NEWSETELEM', 14: 'DELSETELEM', 15: 'NEWGEN', 18: 'NEWOBJ',
     20: 'DELOBJ', 22: 'NEWFLOWTABLE', 24: 'DELFLOWTABLE', 26: 'DESTROYTABLE', 27: 'DESTROYCHAIN',
     28: 'DESTROYRULE', 29: 'DESTROYSET', 30: 'DESTROYSETELEM', 31: 'DESTROYOBJ', 32: 'DESTROYFLOWTABLE'}
FAM = {1: 'inet', 2: 'ip', 3: 'arp', 5: 'netdev', 7: 'bridge', 10: 'ip6', 0: 'unspec'}
def attrs(b):
    out, i = {}, 0
    while i + 4 <= len(b):
        ln, ty = struct.unpack_from('=HH', b, i)
        if ln < 4: break
        out.setdefault(ty & 0x3fff, b[i + 4:i + ln]); i += (ln + 3) & ~3
    return out
s = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, NETLINK_NETFILTER)
s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 8 << 20)
s.bind((0, 0)); s.setsockopt(SOL_NETLINK, NETLINK_ADD_MEMBERSHIP, NFNLGRP_NFTABLES)
mode, out = sys.argv[1], sys.argv[-1]
st = {'messages': 0, 'transactions': 0, 'execs': 0, 'enobufs': 0}
txn_mine, txn_unplaced = False, False
f = open(out, 'w', buffering=1)
def done(*_):
    if mode == 'cost':
        ru, rc = resource.getrusage(resource.RUSAGE_SELF), resource.getrusage(resource.RUSAGE_CHILDREN)
        st['cpu_self_ms'] = round((ru.ru_utime + ru.ru_stime) * 1000, 1); st['cpu_children_ms'] = round((rc.ru_utime + rc.ru_stime) * 1000, 1)
        f.write(json.dumps(st) + '\n')
    f.close(); os._exit(0)
signal.signal(signal.SIGTERM, done)
open(out + '.ready', 'w').close()
while True:
    try: buf = s.recv(1 << 20)
    except OSError as e:
        st['enobufs'] += 1; txn_unplaced = True; continue
    i = 0
    while i + 16 <= len(buf):
        ln, ty, fl, seq, pid = struct.unpack_from('=IHHII', buf, i)
        if ln < 16: break
        sub, msg = ty >> 8, ty & 0xff
        fam, ver, resid = struct.unpack_from('=BBH', buf, i + 16)
        a = attrs(buf[i + 20:i + ln])
        name = T.get(msg, f'type{msg}')
        table = a[1].rstrip(b'\0').decode() if msg != 15 and 1 in a else None
        st['messages'] += 1
        if mode == 'log':
            extra = ''
            if msg == 15:
                gid = struct.unpack('>I', a[1])[0] if 1 in a else None
                pn = a.get(3, b'').rstrip(b'\0').decode(); pp = struct.unpack('>I', a[2])[0] if 2 in a else None
                extra = f' gen={gid} pid={pp} proc={pn} res_id={resid}'
            f.write(f'{name:14} family={FAM.get(fam, fam):6} table={table}{extra}\n')
        else:
            if msg == 15:
                st['transactions'] += 1
                if sys.argv[2] == 'unfiltered' or txn_mine or txn_unplaced:
                    subprocess.run(['nft', 'list', 'table', 'ip', 'pamir'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); st['execs'] += 1
                txn_mine = txn_unplaced = False
            elif table is None: txn_unplaced = True
            elif table == 'pamir' and fam == 2: txn_mine = True
        i += (ln + 3) & ~3

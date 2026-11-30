#!/bin/bash
# Spike 45's addition, part 4: pamird's read of what the relay's status
# directory may hold, as root (pamir-node read-status <dir> <name>): the
# relay (pamir-relay) plants a good file, a link to /etc/shadow, a FIFO with
# no writer, a 1 MiB file, a directory, a second hard link, a socket, a file
# in a subdirectory, a link to /, and a name climbing out.
D4=/run/pamir/relay-status-test; rm -rf $D4; mkdir -p $D4; chown pamir-relay:pamir-relay $D4
as() { setpriv --reuid=pamir-relay --regid=pamir-relay --clear-groups "$@"; }
as sh -c "echo '{\"start\":\"x\",\"state\":\"applied\"}' > $D4/good"
as ln -s /etc/shadow $D4/link
as mkfifo $D4/fifo
as sh -c "head -c 1048576 /dev/zero > $D4/big"
as mkdir $D4/dir
as sh -c "echo '{\"start\":\"x\",\"state\":\"applied\"}' > $D4/one; ln $D4/one $D4/two"
as python3 -c "import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])" $D4/sock
as mkdir $D4/sub; as sh -c "echo '{}' > $D4/sub/x"; as ln -s / $D4/up
for n in good link fifo big dir two sock sub/x up/etc/shadow ../relay-status-test/good .hidden; do
  t0=$(date +%s%N); r=$(timeout 5 pamir-node read-status $D4 "$n" 2>&1 || echo "timed out"); echo "   $n: $r ($(( ($(date +%s%N) - t0) / 1000000 )) ms)"
done
rm -rf $D4

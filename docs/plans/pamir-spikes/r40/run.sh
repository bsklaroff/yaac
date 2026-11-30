#!/bin/bash
# Spike 40, on the host: one distro's container booting systemd, spike 27's
# units installed and the container booted again with them enabled.
t=$1; n=pamir-sdv-$t
podman rm -f $n >/dev/null 2>&1
podman run -d --privileged --dns 127.0.0.1 --name $n -v /home/ben/pamir-spikes:/spikes:ro localhost/pamir-sdv:$t >/dev/null || { echo "$t: would not start"; exit 1; }
for i in $(seq 60); do s=$(podman exec $n systemctl is-system-running 2>/dev/null); case $s in running|degraded) break;; esac; sleep 1; done
[ -z "$s" ] && { echo "$t: systemd did not come up"; podman logs $n 2>&1 | tail -5; exit 1; }
podman exec $n /spikes/r40/inside.sh install
podman restart $n >/dev/null; sleep 2
for i in $(seq 60); do s=$(podman exec $n systemctl is-system-running 2>/dev/null); case $s in running|degraded) break;; esac; sleep 1; done
echo "######## $t"
podman exec $n /spikes/r40/inside.sh check
podman exec $n /spikes/r40/inside.sh danger
podman exec $n /spikes/r40/inside.sh watchdog

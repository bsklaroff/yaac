#!/bin/sh
# Spike 40, inside a distro's systemd container. install: spike 27's units,
# unchanged, plus a static relay. check: after a boot with them enabled.
case $1 in
install)
  cp /spikes/r27/units/*.service /spikes/r27/units/*.socket /etc/systemd/system/
  cp /spikes/r27/units/pamir-floor-init /spikes/r27/units/pamird-standin /usr/local/bin/
  cp /spikes/r40/bin/pamir-relay /usr/local/bin/pamir-relay
  mkdir -p /etc/dnsmasq.d /etc/pamir; cp /spikes/r27/units/dnsmasq-spike.conf /etc/dnsmasq.d/spike.conf
  grep -q '^conf-dir=/etc/dnsmasq.d' /etc/dnsmasq.conf 2>/dev/null || echo 'conf-dir=/etc/dnsmasq.d,.rpmnew,.rpmsave,.rpmorig' >> /etc/dnsmasq.conf
  systemctl daemon-reload
  systemctl enable pamir-floor-init.service pamir-relay.socket pamir-relay.service pamird.service dnsmasq.service 2>&1 | grep -v "^Created symlink"
  ;;
check)
  echo "systemd: $(systemctl --version | head -1)"
  echo "boot: $(systemctl is-system-running 2>&1)"
  for u in pamir-floor-init.service pamir-relay.socket pamir-relay.service pamird.service dnsmasq.service; do printf '  %s %s;' $u "$(systemctl is-active $u)"; done; echo
  echo "journal on the units:"; journalctl -b --no-pager -o short 2>/dev/null | grep -v " kernel: " | sed 's/^[A-Za-z]* [0-9]* [0-9:]* [^ ]* //' | grep -iE "pamir|ordering cycle|NetworkNamespacePath|Unknown (key|lvalue)|Breaking|resources" | grep -vE "^Started|^Starting|^Reached|^Listening" | sort | uniq | head -12 | sed 's/^/  /'
  ls53() { ss -Hlnup 2>/dev/null | awk '$4 ~ /:53$/ {print "udp", $4, $6}'; ss -Hlntp 2>/dev/null | awk '$4 ~ /:53$/ {print "tcp", $4, $6}'; }
  echo "53 in the floor: $(nsenter --net=/run/pamir/floor ss -Hlnup | awk '$4 ~ /:53$/ {print "udp", $4, $6}' | tr '\n' ';') $(nsenter --net=/run/pamir/floor ss -Hlntp | awk '$4 ~ /:53$/ {print "tcp", $4, $6}' | tr '\n' ';')"
  echo "53 in the host's namespace: $(ls53 | grep -v '127.0.0.1:53' | tr '\n' ';') (dnsmasq's 127.0.0.1:53 left out)"
  sh /spikes/r27/pod.sh 2>/dev/null
  echo "query from a pod behind the floor: udp $(ip netns exec pod-eg1 dig +short +time=2 +tries=1 @10.250.0.1 a.test 2>&1 | head -1); tcp $(ip netns exec pod-eg1 dig +short +tcp +time=2 +tries=1 @10.250.0.1 a.test 2>&1 | head -1); relay $(systemctl is-active pamir-relay.service) pid $(systemctl show -p MainPID --value pamir-relay.service), handed fds: $(ls -l /proc/$(systemctl show -p MainPID --value pamir-relay.service)/fd 2>/dev/null | grep -c socket) sockets"
  ;;
danger)
  # The same address on the host's own loopback too: where does the socket go?
  ip addr add 10.250.0.1/32 dev lo 2>/dev/null
  systemctl stop pamir-relay.service pamir-relay.socket; systemctl start pamir-relay.socket; sleep 0.5
  echo "with 10.250.0.1 also on the host's lo: socket $(systemctl is-active pamir-relay.socket); floor: $(nsenter --net=/run/pamir/floor ss -Hlnu | grep -c '10.250.0.1:53'); host: $(ss -Hlnu | grep -c '10.250.0.1:53')"
  ip addr del 10.250.0.1/32 dev lo
  ;;
watchdog)
  systemd-run --unit=wd38 -p Type=notify -p WatchdogSec=10 -p Restart=always -p RestartSec=100ms --setenv=NOTIFY=loop /spikes/r40/bin/pamir-api-standin-wd --api /run/wd.sock >/dev/null 2>&1
  sleep 2; P1=$(systemctl show -p MainPID --value wd38); echo "watchdog unit: $(systemctl is-active wd38), pid $P1, WatchdogUSec $(systemctl show -p WatchdogUSec --value wd38)"
  kill -STOP $P1; sleep 13
  P2=$(systemctl show -p MainPID --value wd38)
  echo "  13 s after SIGSTOP: $(systemctl is-active wd38), pid $P2 ($( [ "$P1" != "$P2" ] && echo restarted || echo SAME)); journal: $(journalctl -u wd38 --no-pager -o cat | grep -iE 'watchdog|killing|scheduled restart' | tr '\n' ';' | cut -c1-260)"
  systemctl stop wd38
  ;;
esac

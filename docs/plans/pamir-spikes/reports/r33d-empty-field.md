The check for the wire plan: a published port's field with no value

**An empty `0xE3` passes at all three, and each tells it from none.**
- HAProxy 3.4.8, Envoy 1.34.0 and Envoy 1.38.9, each on a unix listener with an echo server behind, as in spike 33.
- A stamp whose `0xE3` has length 0 is taken on a loopback published port's stamp and on one off loopback.
- A field after the empty one is still read.

The stamp's destination already gives the port's address and number, so the field has nothing to carry: that it is there is what says the caller came by a published port. This asks whether a stock proxy takes a field of no length, and can tell it from a stamp without the field.

| stamp | HAProxy 3.4.8 | Envoy 1.34.0 | Envoy 1.38.9 |
|---|---|---|---|
| import: `192.0.0.8:0 → 192.0.0.8:0`, `0xE2` pod, no `0xE3` | passes; `pod=cli-imp`, field not found | passes; `pod=cli-imp port=-` | same |
| loopback published port: `192.0.0.8:0 → 127.0.0.1:8790`, `0xE3` empty | passes; field found, value empty | passes; `port=` (an empty string, where none is `-`) | same |
| published port off loopback: `203.0.113.9:51234 → 198.51.100.7:8443`, `0xE3` empty | passes; field found; client `203.0.113.9:51234`, dst `198.51.100.7:8443` | passes; `port=`; client `203.0.113.9:51234`, local `198.51.100.7:8443` | same |
| loopback published port, `0xE3` holding `8790` | passes; field found, value `38373930` | passes; `port=8790` | same |
| `0xE3` empty, then `0xE2` pod | passes; field found, `pod=after` | passes; `port=` and `pod=after` | same |

- **HAProxy** finds the field with `fc_pp_tlv(0xE3) -m found`, in a `tcp-request session` rule. `fc_pp_tlv(0xE3)` alone gives nothing for an empty field, as for none, so a rule has to ask whether it was found and not what it holds.
- **Envoy** puts an empty string under the rule's metadata key, where a stamp without the field leaves the key unset. Its access log prints the two apart.

Not run: an Envoy route or filter chain chosen by the field's being there, the access log alone having shown it; IPv6.

Scripts: `r33/send4.py`, `r33/echo.py`, `r33/haproxy-found.cfg`, with `r33/envoy.yaml` as it was. Each proxy ran in a container with a directory of sockets mounted at `/sockets`, the echo server on the host in that directory. Ran 2026-12-02.

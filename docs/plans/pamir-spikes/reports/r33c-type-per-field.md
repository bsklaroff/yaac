The check queued with spike 37: a type for each field

**Every field is read by its type at all three proxies.**
- Envoy 1.34.0 and 1.38.9: one `proxy_protocol` rule per type, each into its own dynamic-metadata key.
- HAProxy 3.4.8: `fc_pp_tlv(<type>)` for each.

**None of `0xE1`–`0xE4` is treated specially by either.** The format's own types are `0x01`–`0x05`, `0x20`–`0x25` and `0x30`, and `0xE0`–`0xEF` is the range it leaves to users. Neither proxy names, drops or interprets these four. Both report the client as `192.0.0.8:0`.

Types as the plan now has them: `0xE1` the looked-up name, `0xE2` the calling pod's id, `0xE3` a published port, `0xE4` the calling node. Values are plain, with no subtype byte. Each stamp is IPv4, with `192.0.0.8:0` wherever there's no address.

| stamp | Envoy 1.34.0 | Envoy 1.38.9 | HAProxy 3.4.8 |
|---|---|---|---|
| outbound: `192.0.0.8:0 → 93.184.216.34:443`, `0xE2` pod, `0xE1` name | passes; `name=example.com pod=cli-out`; client `192.0.0.8:0`, local `93.184.216.34:443` | same | passes; `name=example.com pod=cli-out`; client `192.0.0.8:0`, dst `93.184.216.34:443` |
| published port: `192.0.0.8:0 → 127.0.0.1:8790`, `0xE3` | passes; `port=web` | same | passes; `port=web` |
| import: `192.0.0.8:0 → 192.0.0.8:0`, `0xE2` | passes; `pod=cli-imp` | same | passes; `pod=cli-imp` |
| (for completeness) import with `0xE2` and `0xE4` node | passes; `pod=cli-node node=worker-1` | same | passes; `pod=cli-node node=worker-1` |

Both fields of the outbound stamp are read, unlike the one-type-with-subtypes form, where each proxy read only the first.

Scripts: /home/ben/pamir-spikes/r33/ (send3.py, run3.sh; envoy.yaml with a rule per type; haproxy.cfg logging each); output result3.txt.

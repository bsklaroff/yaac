# Remote hosting: yaac on an always-on server

One always-on machine running the whole stack, and thin clients that
reach it over a private [Tailscale](https://tailscale.com) tailnet.
Workspaces keep running when every client disconnects. Several teammates
can share the machine, each as their own user (docs/multi-user.md). A
single user can skip Tailscale and use an SSH tunnel ("Single user over
SSH").

```
SERVER MACHINE (on the tailnet)
  containerless: host process on 127.0.0.1:8787, fronted by `tailscale serve`
  k8s on kind:   server pod published at 127.0.0.1:8790, fronted by `tailscale serve`,
                 or by the Tailscale operator's Ingress
  k8s --byo:     server pod, fronted by the Tailscale operator's Ingress

LAPTOP (on the tailnet, logged in as a tailnet user)
  yaac CLI          ── RPC + terminal WebSockets ─► server
  browser           ── https://srv.<tailnet>.ts.net
  desktop app       ── the webapp, plus its auth daemon's outbound WS ─► server
                       (catches tool sign-ins' redirects on the laptop)

PHONE: browser or the iPhone app (ios/README.md). Full webapp, tool
       sign-in included.
```

No client holds a credential. The server works out who is calling from the
request (see "Security model"): in a `tailnet` install every request comes
through `tailscale serve`, from the **tailnet user** serve names. Nothing in
the CLI or webapp assumes the server is on the same machine. The one
exception is a program off the tailnet, which may hold a token for the
separate token listener ("Token access").

## Access modes

An install runs in exactly one access mode. The mode is recorded in the
install's database and checked on every start, so a forgotten flag or env
var cannot change who the server admits.

| Mode | Admits | Users |
|---|---|---|
| `local` | loopback only (and the token listener, if started); anything through `serve` is refused | one built-in user with no login, owning everything |
| `tailnet` | only `serve` with a tailnet identity; plain loopback is refused | a user per tailnet login, created on first sight |

- **A fresh install** takes the mode of the command that first starts it:
  `yaac server start` and `yaac cluster install` give `local`; `yaac server
  start --tailnet <host>` and `yaac cluster install --tailnet [<host>]` (or
  `--byo`) give `tailnet`. An install upgraded from before access modes counts as
  `local` if it holds any data.
- **Every later start must ask for the recorded mode.** `yaac server start`
  and `restart` take the same `--tailnet <host>` each time. A start asking
  for another mode is refused with the command that fixes it, and a refusing
  server stops (host) or keeps answering `/health` with the reason, which
  `yaac cluster install` and `yaac cluster status` print (k8s).
- **A `tailnet` install needs an admin.** A start that finds none (a fresh
  install, or one from before roles) is refused unless it names one or
  more with `--admin <login>`, and those logins become the admins
  (docs/multi-user.md "Roles").
- **`local` → `tailnet` is one-way and needs exactly one `--admin <login>`**
  on that start. It gives the built-in user that tailnet login, so the
  admin keeps every project, credential and setting the install had.
  More admins can be named once it has switched.
- **`tailnet` → `local` is refused.**
- **A yaac server nested in a workspace is always `local`**: it is reached
  through its outer workspace's forward, which only that workspace's owner
  can open. `--tailnet` there is refused.
- **One loopback exception in `tailnet` mode**: a containerless workspace's
  `yaac-mama` posts `/workspace/mama` over loopback with the workspace's
  bearer token, which that route checks. (Under k8s it arrives on the egress
  proxy's own relay listener.)

`GET /whoami` returns the caller, with its user id, and the install's users.
The token listener ("Token access") is outside the modes: it admits a
token in either one, and nothing else.

## Server setup

A **containerless** server is a host process behind the machine's own
`tailscale serve`:

```sh
tailscale up
tailscale serve --bg http://127.0.0.1:8787            # `serve`, never `funnel`
yaac server start --tailnet srv.<tailnet>.ts.net \
  --admin you@example.com                              # a fresh install, or a local one switching
```

`tailscale serve --bg <target>` serves `https://<this machine's MagicDNS
name>/` on port 443. Changing serve needs root, or a one-time `sudo
tailscale set --operator=$USER`. `--tailnet` names that MagicDNS name. The
server admits that name, and `yaac server start` registers its `https://`
origin as this machine's server, so the CLI here goes through `serve` too
and must run as a tailnet user. Give every later `yaac server start` and
`restart` the same `--tailnet` (in a systemd unit, say).

A **kind** server can be published the same way, by the machine's own
`tailscale serve` in front of the port kind publishes it on:

```sh
tailscale serve --bg http://127.0.0.1:8790            # the kind install's port
yaac cluster install --tailnet srv.<tailnet>.ts.net \
  --admin you@example.com                              # --admin for a fresh or local install
```

Install runs the server in `tailnet` mode admitting that name, waits for
`https://srv.<tailnet>.ts.net` to answer, and registers it, so every client,
this machine's CLI included, goes through serve. It does not configure serve
itself; if the name never answers it prints the `tailscale serve` command
for the cluster's port. Later `yaac cluster start|restart` read the name back
from the server Deployment, so they need no flag; a later `yaac cluster
install` takes the same `--tailnet <host>`, as every install of a `tailnet`
server must.

A kind or **byo** server can instead be published by the Tailscale
Kubernetes operator, at its own tailnet device:

```sh
TS_OAUTH_CLIENT_ID=… TS_OAUTH_CLIENT_SECRET=… \
  yaac cluster install --tailnet --admin you@example.com \
  && yaac cluster check                                  # this machine's kind cluster
yaac cluster install --byo --rwx-storage-class <nfs-class> \
  --admin you@example.com && yaac cluster check          # a cluster you bring
```

`--tailnet` publishes the server through a `tailscale`-class Ingress
(docs/server-in-cluster.md "Reachability"), runs it in `tailnet` mode, and
registers `https://yaac.<tailnet>.ts.net` as the server's origin. A fresh
install, or an existing `local` one switching, needs `--admin <login>` as
above. On kind this
replaces `127.0.0.1`, so every client, including this machine's CLI, uses
the tailnet name and must be logged in as a tailnet user (install warns when
it is not). `--byo` (docs/cluster-setup.md "Bring your own cluster") always
uses this fronting, since a cloud cluster has no loopback to publish on.

The operator's Ingress proxy is the same code as `tailscale serve`: it
terminates TLS and stamps the caller's identity the same way. It needs an
OAuth client with the tags its proxies use
(https://tailscale.com/kb/1236/kubernetes-operator), and HTTPS certificates
enabled for the tailnet. On kind, install sets the operator up itself from
its pinned manifest (`install/tailscale-operator.ts`), given the client in
`TS_OAUTH_CLIENT_ID` / `TS_OAUTH_CLIENT_SECRET`, and converges it on later
runs; an operator it did not put there, or its leftover CRDs and
IngressClass, is left as it is, and install refuses rather than replace it. On a byo cluster
the operator is the cluster owner's: install only checks for it, and
refuses, printing this command, until it is present:

```sh
helm upgrade --install tailscale-operator tailscale/tailscale-operator \
  --namespace=tailscale --create-namespace \
  --set-string oauth.clientId=… --set-string oauth.clientSecret=…
```

**Decide who on the tailnet may use it.** Anyone whose device can reach the
server's device (or the operator's Ingress device) becomes a user of the
install on their first request. On a tailnet that is yours alone, there is
nothing to do. On a shared one, add an ACL grant that lets only the intended
users reach that device (or its tag) on port 443. That grant is the whole
access list, together with the site tunnel's grant once the server has a
name of its own (below).

## A name of your own

A k8s install with tailnet sites (docs/public-sites.md "Tailnet sites") can
also serve the server at a name under its site domain, such as
`yaac.apps.example.com`, still only to the tailnet:

```sh
yaac cluster install --tailnet --site-domain apps.example.com \
  --server-name yaac.apps.example.com
yaac remote add https://yaac.apps.example.com      # on a client
```

Tailscale cannot do this itself: `serve` and the operator's Ingress get
certificates only for `*.ts.net` names, and exposing the server at layer 4
behind a proxy of one's own would carry no identity. The tailnet site
tunnel already does what the name needs. It answers DNS for every name
under the domain on the tailnet and holds the domain's wildcard
certificate. For each request, tailgate asks tailscaled who holds the
caller's address and stamps the headers `serve` stamps
(`Tailscale-User-Login`, `Tailscale-User-Name`, `X-Forwarded-For`,
`X-Forwarded-Proto: https`), replacing any the client sent. It sends
requests for the server name to the server's Service rather than to the
site router. The server admits the name beside its fronting's
(`YAAC_ALLOWED_HOSTS`), and its ingress policy admits the tunnel's pod
(docs/server-in-cluster.md "The ingress policy is the wall"). The server
identifies callers there exactly as it does behind `serve`.

- **The fronting's origin keeps working**, and stays the origin install
  registers on its own machine. The name is an extra way in.
- **The name is one label under the site domain**, which is what the
  wildcard certificate covers, and no site may hold it: install refuses a
  name a tailnet site serves, and site publish refuses every name the
  server answers at. The tunnel's Secret records the name, so later installs keep
  it; `--no-server-name` drops it.
- **Anyone the tailnet lets reach the site tunnel can reach the server at
  this name.** The tunnel's ACL grant (its tag on 443) is part of the
  server's access list from then on.
- **The tunnel is one replica.** While it restarts, the name does not
  answer; the fronting's origin does.
- **The server is same-site with every tailnet site.** Under `*.ts.net`
  each name is its own site, since `ts.net` is a public suffix. Under the
  site domain, a site's page is same-site with the server. Both guards (see
  "Security model") still refuse its calls: `Origin` must match exactly,
  and `Sec-Fetch-Site` admits only `same-origin` (bar top-level
  navigations, which cross-site pages may make too). What remains is that
  browsers isolate processes by site, so a site's page may share a renderer
  process with the server's.

## Token access

A program on a machine that is not on the tailnet (a CI job, a backend,
another VM in the same private network) reaches the server through a third
listener, which admits a caller by bearer token alone and serves the API's
HTTP routes as a **delegate** of the user the token is bound to
(docs/multi-user.md "Authorization"): every read, and the writes an agent
has through `yaac-mama`, in any of that user's projects, up to the token's
permission-mode ceiling. Never as a person and never with the admin role.

```sh
# containerless: the server binds exactly this address; give it on every start
yaac server start --token-listen 10.0.1.2:8443
# a cluster: kept for later installs until --no-token-listen
yaac cluster install --token-listen 10.0.1.2:8443
yaac token create ci --expires 90d          # prints the token, once
curl --pinnedpubkey 'sha256//…' -H "Authorization: Bearer $TOKEN" https://10.0.1.2:8443/api/whoami
```

- **The address is one IP literal the machine (or a node) holds**: a
  private VPC address, loopback for an SSH tunnel, a tailnet address, or a
  public one if you mean it. A hostname, an interface name and a wildcard
  are refused, and there is no default. An address that cannot be bound
  fails the start; the port is never changed for you. How a cluster holds
  it is docs/server-in-cluster.md "The token endpoint".
- **TLS ends in the server**, with a certificate yaac generates: an ECDSA
  P-256 key and a self-signed certificate naming the address, valid ten
  years. It is `token-tls/` in the server-local tier on a host install and
  the `yaac-server-token-tls` Secret on a cluster. A pair yaac made is
  reissued on the same key when the address changes or it nears expiry,
  never regenerated, so the key fingerprint the start prints (and `yaac
  server status` / `yaac cluster status` print again) stays what callers
  pin. A caller pins that fingerprint (`curl --pinnedpubkey`) or trusts the
  certificate file as its CA (`curl --cacert`), which works because the
  certificate names the address. The listener re-reads the pair every 30 s
  and swaps in a new one that is whole and matches, keeping the last good
  one otherwise; a pair someone else put there is served as it is.
- **What it serves**: the API's HTTP routes behind the token, `/api/health`
  included. No SPA and no WebSocket route, so a deleted binding refuses its
  very next request and has no open socket to outlive it. `Host`,
  `Tailscale-*` and `X-Forwarded-*` are never read, so no request here is
  `local`. A token is read from the `Authorization` header only, never a
  query string, and the header is never logged.
- **Hardened as a network-facing port**: Node's header and request
  timeouts, a cap on open connections, and, once an address has failed to
  authenticate ten times in a minute, 429 for its further failures. A
  request carrying a valid token is always served: on a cluster the source
  is the forwarder's or a node's address, which every caller may share, so
  refusing it would let anyone lock everyone out, and a token cannot be
  guessed either way. A refusal is logged with its source address and
  reason and nothing else of the request. An issuer whose discovery fails
  is not asked again for 30 s.
- **A server nested in a workspace refuses `--token-listen`.**

**Bindings** are what a token resolves to, made by the user they act as,
over the main origin (`yaac token …`, or Settings → Credentials → Tokens):

- a **personal access token** (`yaac token create <label>`): `yaac_pat_`
  and 32 random bytes, shown once; only its SHA-256 is stored;
- an **OIDC identity** (`yaac token bind <label> --issuer <url> --subject
  <sub> [--claim name=value]…`): tokens an issuer such as Google or GitHub
  Actions mints for that exact subject, naming the audience the binding
  was given (`yaac:` and 16 random bytes). The issuer must be `https` on a
  public DNS name, and its discovery document must name it exactly; a
  GitHub Actions binding must also pin `repository_id` and
  `repository_owner_id`, which survive a rename. A token is checked in
  this order, so a token naming no binding costs no network I/O: size and
  shape, its audience picks the binding, its issuer, the signature
  (`RS256`/`ES256`, keys fetched from the issuer's `jwks_uri` and refetched
  on an unknown `kid` at most once per cooldown, failing closed), `exp` and
  `iat` with a minute's tolerance and a lifetime of at most an hour, then
  the subject and each pinned claim. A verified token for another subject
  is refused and recorded, and Settings shows it beside the expected one.

Each takes `--expires <duration>` and `--permission-mode <mode>` (the
ceiling; by default the driver's default mode: `bypass` under `k8s`,
`accept-edits` under `containerless`, so a containerless token needs
`--permission-mode bypass` to launch pi or run inline steps). A binding
stops working from the next request when it is deleted (by its owner, or
by an admin under Settings → Users or `yaac --user <user> token delete`),
when it expires, or when its owner's row goes. Removing someone from the
tailnet changes nothing on the server, so a departed user's bindings work
until an admin deletes them; an expiry bounds that without anyone acting.
An identity disabled at its issuer keeps working until the tokens it
already minted expire, which the one-hour bound limits.

A token cannot list, mint or delete bindings, and an agent cannot mint
one for its owner: those routes are a person's. `GET /whoami` answers the
delegate a token resolves to, the request log prints `<login> via token
<label>`, and a workspace a token created shows `via token <label>`.

**On a host install a token is code execution on that machine, from the
network the address is on.** A workspace is a process running as the
server's user with real credentials, and a token can start one with a
prompt of its choosing; the ceiling decides only whether its agent asks
before running a command. The start prints this. Bind an address only
trusted machines reach.

**Never hand a workspace a token.** A k8s workspace whose project
allowlist names the node address can reach the endpoint through the egress
proxy; a PAT there would widen it from its own project to all of its
user's, at the token's ceiling. No agent can mint one itself.

A backend that wants to know when its workspaces' turns end, without
polling, sets its project's webhook (docs/webhooks.md) in person, and keeps
to the workspaces it created by the `workspaceId`s its create calls
returned.

The `yaac` CLI, the desktop app and the browser are not token callers:
they stay on loopback and the tailnet.

### Typed clients

Each npm release carries an OpenAPI 3.1 document of its HTTP API at
`dist/openapi.json`: path and query parameters, request bodies, and
responses, with the shared error body as each route's `default`. It
describes the API, not what a token may do: it also lists the routes a
token is always refused (403), such as minting or listing bindings and an
admin's. A program in another language generates its models and calls
from the document of the version its server runs (`version` on
`/api/health`):

```sh
curl -o yaac-openapi.json https://unpkg.com/@bsklaroff/yaac@<version>/dist/openapi.json
openapi-python-client generate --path yaac-openapi.json   # or any OpenAPI generator
```

`pnpm gen:openapi [out.json]` writes it (`scripts/gen-openapi.ts`), and
`pnpm publish` runs it, so a release's document is made from the code it
ships. A server run from source answers `version: null`, and one built
from an unreleased commit has no release document, so generate from that
checkout instead. `pnpm lint` runs it too, writing nothing, so a route it
cannot describe fails there rather than at the next release. It reads the
types the routes already carry, so nothing describes the API twice: the
TypeScript checker reads Hono's `AppType`, and a schema equal to one of
`@yaac/shared/types`' named types becomes a component under that name. It
fails on a route the document leaves out, other than yaac-mama's RPC and
the git smart-HTTP routes, which no token caller speaks, and on a route
whose handler returns a bare `Response` unless it names it: the
provisioning streams (`workspace/create`, `rerun`, `restart`) are described
as `application/x-ndjson` with an untyped body.

Response objects are open (no `additionalProperties: false`), so a client
generated from an older release keeps working when a later one adds
fields or routes; regenerating picks those up. A removed or retyped field
is a breaking change.

## Client setup

```sh
yaac remote add https://srv.<tailnet>.ts.net   # prints who the server says you are
yaac workspace list                             # talks to the server
```

`yaac remote list` shows the saved servers, `yaac remote connect <url>`
switches between them, and `yaac remote disconnect` deselects the remote
without forgetting it.
With nothing selected, a client reaches no server, not even one on the same
machine (docs/server-selection.md).

The device must be logged in to the tailnet as a user. A **tagged** device
(enrolled under an ACL tag rather than a person) has no user, so `serve`
adds no identity and the server refuses its requests, as it does Funnel
traffic. `yaac remote add` reports this.

On a phone, open the server's origin in a browser, or scan the QR code in
the webapp's Settings → General with the iPhone app (ios/README.md), which
keeps a list of servers to switch between. To revoke a lost device, remove
it from the tailnet in the Tailscale admin console; nothing on the server
changes.

## Single user over SSH

Without a tailnet, one user can reach a `local` install through an SSH
port-forward. sshd connects to the server's loopback port, and the client
addresses it as `127.0.0.1`, so the server sees an ordinary local request
and admits the caller as the built-in user, the install's admin:

```sh
ssh -N -L 9787:127.0.0.1:8787 you@srv     # 8790 for a kind install
yaac remote add http://127.0.0.1:9787
```

The local port may differ from the server's (pick one that does not clash
with a server on the laptop), since the Host check ignores the port and a
browser's Origin carries the same port as its Host. The browser and the
desktop app use the same origin. Terminals, workspace forwards
(docs/port-forward-tunnel.md) and tool sign-ins all travel over the one
tunnel, so it needs no other `-L`.

- **It is one user.** Everyone who tunnels in is the built-in user, which
  is no more than SSH access to the machine already grants. Shared setups
  use the tailnet.
- **A `tailnet` install refuses it**, since that mode admits only requests
  through serve.
- **Keep the laptop's end on loopback.** A tunnel bound to a LAN address
  and browsed by that address fails the Host check.

## What works remotely

Everything goes through the server, so the CLI and webapp behave the same
against a local or remote server:

- **Workspaces**: create, list, attach, shell, restart, stop. The terminal
  uses the server's PTY WebSocket (`C-b d` detaches).
- **Settings**: each `yaac config` command reads and writes its setting
  through the server, a Dockerfile from a local file or stdin.
- **Tool credentials**: the server runs the Claude/Codex OAuth sign-in for
  every client (docs/tool-sign-in.md). In the desktop app and from `yaac
  auth update` on a laptop, the vendor sends the browser back to a loopback
  listener on that machine and nothing needs pasting. Anywhere else (a
  plain browser, the iPhone app, the CLI over SSH) the user pastes the code
  Claude's page shows, or enters Codex's device code.
- **Dev-server previews**: the desktop app and the iPhone app (ios/README.md)
  each forward a workspace's port to their own loopback, over a WebSocket
  through `serve` that only the workspace's owner may open, and show it in
  their preview. Only the server's HTTPS port needs to be reachable. `yaac
  forward` does the same for a browser on a laptop, at `localhost:<port>`.
  The webapp in a plain browser offers no preview
  (docs/port-forward-tunnel.md).
- **Git credentials**: managed in the webapp and assigned per project. An
  SSH key is generated and stored encrypted by the server; you register its
  public half with the git host (docs/git-credentials.md).
- **Project environment and secrets**: edited in the webapp (Settings →
  Project → Environment) and stored with the project, secrets
  encrypted at rest. Under `k8s` a secret's value never enters a workspace;
  the egress proxy injects it in flight. A run secret, which only a
  workflow naming it gets, on a commit a person approved, is the exception
  (docs/project-config.md "Run secrets").

Things to keep in mind:

- **Nothing you configure names a path on the server.** Nothing mounts a
  host directory into a workspace; use `cacheVolumes` for a directory that
  should persist across workspaces.
- **The git identity workspaces commit under is a per-user setting on the
  server.** The desktop app and the browser sign-in of `yaac auth update`
  seed yours from your machine's git config when you have none; `yaac
  server start`, `yaac cluster install` and an API-key login do not. A
  CLI-only user sets it with `yaac config git-identity --name <name> --email
  <email>` (or Settings → General). Until then, workspace create is refused
  with that instruction.
- **Workspaces run in your time zone, not the server's.** The web app, the
  desktop app and `yaac workspace create` report the device's zone, and
  workspaces launch with it as `TZ`. With devices in several zones the last
  report wins, unless a zone is pinned in Settings → General.
- **Machine-scoped commands** act on the machine they run on and ignore the
  remote setting: `yaac server *` and `yaac cluster *`.
- A client/server version mismatch prints a one-time warning (the server
  reports its build id on every response). Upgrade whichever side is behind.

## Security model

- **The tailnet is the trust boundary.** Only enrolled devices can reach the
  `*.ts.net` name. WireGuard encrypts the traffic and `serve` adds TLS.
  Never use `tailscale funnel`. The tailnet's ACLs decide who may reach the
  server, and everyone who can is a user, who may read every other user's
  data and change only their own (docs/multi-user.md).
- **The caller's identity comes from the request** (`identify()` in
  `api/http/web-auth.ts`), checked after the Host, Origin and Sec-Fetch-Site
  guards, and then held against the access mode:

  | The request | Is treated as |
  |---|---|
  | came through serve (has `X-Forwarded-For` or a `Tailscale-User-Login`/`-Name` header) and has `Tailscale-User-Login` | that tailnet user in `tailnet` mode; refused in `local` mode |
  | came through serve, but has no `Tailscale-User-Login` | refused (a tagged device, or Funnel) |
  | did not come through serve, and has a loopback `Host` | the built-in user in `local` mode; refused in `tailnet` mode, bar `yaac-mama` (see "Access modes") |
  | did not come through serve, and has any other `Host` | refused, or local inside a workspace (below) |
  | reached the token listener with `Authorization: Bearer` naming a binding | a delegate of that binding's user, in either mode ("Token access") |

  A tailnet user's row is written on first sight and at most hourly after,
  not on every request.

  Every route a client calls, HTTP and WebSocket, is under `/api` (docs
  name routes relative to it: `GET /whoami` means `/api/whoami`); the rest
  is the SPA. `/api/health`, `/` and `/assets/*` need no identity, so an
  unidentified browser can still load the app and be told why it was
  refused. `GET /whoami` returns what the server decided, and the request
  log names the tailnet user on every line.
- **A workspace hostname never reaches the API.** A request whose `Host`
  is `<port>.<id8>.localhost` is routed to that workspace port before any
  of this runs, and only in a `local` install for a request that did not
  come through serve; anything else naming one gets a 403
  (docs/workspace-hostnames.md). Such a page is cross-site to the server,
  so the guards below refuse its calls to the API.
- **There is no "this server is fronted" switch to forget.** The access mode
  is recorded, not configured per start. A non-loopback name is admitted
  only if it is the install's tailnet name (or its server name, see "A name
  of your own"), and every request to such a name must carry serve's
  identity headers. Any other front (an nginx that sets
  no identity, a plain TCP exposure, Funnel) is refused.
- **The only ways to reach the server are loopback and `serve`**, plus the
  tailnet site tunnel for a server name, which stamps identity as `serve`
  does, and the token listener ("Token access"), which is a listener of its
  own: it never runs `identify()` and admits nothing but a token, so no
  request on it can be taken for loopback. In a
  `local` install a request that did not come through serve and names a
  loopback Host is treated as the owner, so no other path may exist. A host server refuses to start with
  a non-loopback `YAAC_BIND_ADDR`. For the in-cluster server, the ingress
  NetworkPolicies do this job, which makes them part of authentication
  (docs/server-in-cluster.md "The ingress policy is the wall").

  A local process can forge any of these headers and gains nothing: it
  already owns the data dir. For the same reason, a machine shared with
  other OS users is not a supported shared setup, since they would count as
  local too. Serve it over the tailnet instead.
- **A browser sends its identity with every request**, at loopback and over
  the tailnet. Three guards protect it from malicious sites, on every
  request including WebSocket upgrades. The browser sets these headers and
  page JavaScript cannot forge them:
  - `Host` must be loopback or an allowed name (stops DNS rebinding). A
    server inside a workspace also admits that workspace's own hostnames
    (`<port>.<id8>.localhost`, docs/workspace-hostnames.md), which is how the
    workspace previews it. Chromium (so the desktop app) and Firefox resolve
    `.localhost` names to loopback themselves, so a page there cannot rebind
    one. Safari and WKWebView on macOS before 26 ask the network's DNS
    instead; there a rebind needs an attacker who controls the victim's
    resolver and knows the workspace's id8, the same exposure every
    workspace dev server already has under these names. The absolute form
    with a trailing dot is not admitted, since it is the form most likely to
    reach the system resolver.
  - `Origin` must exactly match the origin the request was sent to: scheme,
    host and port.
  - `Sec-Fetch-Site` must be `same-origin` or `none`, unless the request is
    a top-level `GET` navigation.

  The port check matters because some pages share the server's hostname
  and run untrusted repo code: a workspace's forwarded dev server (at
  `127.0.0.1:<port>`) and the desktop preview pane. Refusing `OPTIONS` stops a cross-origin page from adding a
  custom header such as a forged `Tailscale-User-Login` or
  `X-Forwarded-Proto`, since that needs a CORS preflight.
- **A yaac server inside a workspace (`YAAC_WORKSPACE_ID` set) treats any
  request that did not come through serve as local, whatever its Host.** It
  is always `local`, and may be reached as `srv.<tailnet>.ts.net:<port>`
  through the outer install's port forward (with that name in its
  `YAAC_ALLOWED_HOSTS`), a path the strict rule would refuse. Requests
  through serve are refused.
- Tool credentials travel only over the identified API (`PUT /auth/:tool`),
  never through the stream relay or the browser.

### What `tailscale serve` does

The rules above rely on this behavior, observed with tailscale 1.102 (and
the operator's `tailscale`-class Ingress proxy, operator 1.102) from both
user-owned and tagged devices, on plain requests and WebSocket upgrades:

- From a user-owned device it sets `Tailscale-User-Login` (e.g. an email
  address), `Tailscale-User-Name` (the display name) and
  `Tailscale-User-Profile-Pic`, replacing any client-supplied copies. From a
  tagged device it strips them and adds nothing.
- It sets `X-Forwarded-For` to the device's tailnet address on every
  request, replacing any client value, and `X-Forwarded-Proto: https`. The
  Origin guard reads the latter as the browser's scheme; without it, every
  browser write and WebSocket over the tailnet would be refused.
- It keeps the client's `Host`. A forged `Host: 127.0.0.1` arrives as sent,
  but with the forwarding headers beside it, so the server treats it as
  proxied, never local.
- A device's request to its own ts.net name also goes through serve.

The server decodes RFC 2047 encoded words (`=?utf-8?q?…?=`), the form a
non-ASCII display name takes in a header.

## Not yet covered

- **Surviving a reboot** (a systemd unit for the server, restarting the
  cluster on boot). For now, after a reboot run `yaac server start` with the
  install's flags (containerless) or `yaac cluster install` (k8s).
- **Tagged devices as callers**: resolving a tagged device's address through
  the tailscaled socket (`whois`) would let the server admit it.

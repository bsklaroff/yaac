/**
 * Patches pi-acp (the pinned release, see `ACP_ADAPTERS.pi`).
 *
 *   node pi-acp.js <pi-acp>/dist/index.js
 *
 * Run by `dockerfiles/Dockerfile.tools` and by the containerless driver's
 * install, right after npm installs pi-acp. A pi-acp bump the edits no
 * longer fit fails the install (`applyEdits`). Bump the patch's `revision`
 * in `@yaac/shared/tool-install` whenever its edits change.
 *
 * Seven changes, each deletable on its own once a pi-acp release makes it
 * unnecessary:
 *
 * 1. A steer pi accepted too late is not stranded. pi awaits its extensions
 *    between its last queue check and emitting `agent_settled`, so a steer
 *    landing there is accepted but never delivered, and pi-acp has already
 *    answered `injected`. On settle, `clear_queue` recovers any such message
 *    and the same turn continues with it, so the turn's `session/prompt`
 *    reply comes after it (docs/agent-modes.md, "Sending mid-turn"). Goes
 *    once pi delivers a steer it accepts, or pi-acp recovers it.
 *
 * 2. Bash output as appends (`bashOutputDelta` below). Goes once pi-acp's
 *    own `terminal_output` stays an append past pi's tail window.
 *
 * 3. A run pi starts on its own (an extension command's, after the command
 *    answered `handled`, or one an extension starts any time) is reported
 *    as running, in the `_meta.piAcp.running` report pi-acp already sends
 *    for its own turns and clears when that run settles. pi-acp holds
 *    prompts behind such a run but does not say it runs, so yaac would show
 *    the conversation idle through it ("The agent can start turns itself").
 *    Goes once pi-acp reports these runs.
 *
 * 4. Compactions as ACP `compaction_update`s, the shape claude's and codex's
 *    adapters send a client declaring `session.compaction`, so yaac shows
 *    one as a compaction and starts a new page there. pi-acp reports an
 *    automatic one, and `/compact`, as agent text. The summary goes in the
 *    update, and the trigger and token counts in its `_meta` under
 *    `yaac/compaction`, as the server reads them (`COMPACTION_META`). Goes
 *    once pi-acp reports compactions this way itself.
 *
 * 5. pi trusts the workspace's project, as the TUI launch's `--approve`
 *    makes it. pi asks before loading a project's `.pi/` resources and
 *    `.agents/skills`, and in RPC mode, with no one to ask, it loads none
 *    of them, so the repo skills the Skills view lists for pi would be
 *    missing. Goes once pi-acp can pass pi flags through.
 *
 * 6. pi-acp's session map goes beside `PI_CODING_AGENT_DIR` rather than in
 *    `~/.pi/pi-acp`. Under containerless `$HOME` is the user's own, so
 *    otherwise every workspace and the user's own pi-acp would share one
 *    map, written without a lock. Goes once pi-acp reads its paths from
 *    pi's agent dir.
 *
 * 7. No version probe. `PI_SKIP_VERSION_CHECK`, which every workspace sets,
 *    turns off pi-acp's update notice, but each `session/new` still runs
 *    `pi --version` to head its startup banner: under gVisor about a second
 *    of every session's start. The banner keeps its context and skill lists
 *    without the version line. Goes once pi-acp stops spawning pi for its
 *    banner.
 */

import { applyEdits, patchFileFromArgv } from './apply-edits.js'

/**
 * What a bash call's `terminal_output` carries: the text that follows
 * `previous` in `next`, two successive snapshots of its output. yaac appends
 * each one to the call's output (`AcpProjection`), so it must be only what is
 * new. A snapshot is the whole output until it passes pi's tail window
 * (2000 lines or 50KB); from then on each one is the latest window, which
 * starts later than the one before and drops the output's trailing newline.
 * pi-acp's own version sends such a window whole. This one compares both
 * snapshots without a trailing newline, so a line's newline is sent with the
 * text after it, finds the longest end of `previous` that `next` starts
 * with, and returns the rest of `next`. A window with no such overlap
 * follows more output than the window holds, so the lines between are lost;
 * it starts on a line of its own. Output that repeats one line can overlap
 * more than it really did, so a few new lines may go unshown; a resent
 * window would duplicate thousands.
 */
function bashOutputDelta(previous, next) {
  const trim = (text) => text.endsWith("\n") ? text.slice(0, -1) : text;
  const [before, after] = [trim(previous), trim(next)];
  let overlap = 0;
  for (let at = before.indexOf(after[0]); after !== "" && at !== -1; at = before.indexOf(after[0], at + 1)) {
    if (after.startsWith(before.slice(at))) {
      overlap = before.length - at;
      break;
    }
  }
  return overlap === 0 && before !== "" && after !== "" ? "\n" + after : after.slice(overlap);
}

/** Each edit: an exact anchor in pi-acp's bundled dist, and its replacement. */
const EDITS = [
  {
    name: 'clear_queue returns what it cleared',
    anchor: `    if (!res.success) throw new Error(\`pi clear_queue failed: \${res.error ?? JSON.stringify(res.data)}\`);
`,
    insert: 'after',
    text: `    return res.data;
`,
  },
  {
    name: 'steers of the running turn',
    anchor: `  steersInFlight = /* @__PURE__ */ new Set();
`,
    insert: 'after',
    text: `  // yaac: steers sent during the current run, to recover one pi accepted too late to deliver.
  yaacSteers = [];
`,
  },
  {
    name: 'record each steer',
    anchor: `  async steer(message, images = []) {
    const steer = this.proc.steer(message, images);
`,
    insert: 'after',
    text: `    this.yaacSteers.push({ message, images });
`,
  },
  {
    name: 'recover stranded steers',
    anchor: `  handlePiEvent(ev) {
`,
    insert: 'before',
    text: `  async yaacContinueWithStrandedSteers() {
    const sent = this.yaacSteers.splice(0);
    let stranded = [];
    try {
      stranded = (await this.proc.clearQueue())?.steering ?? [];
    } catch {
    }
    if (this.disposed || this.terminalError) return;
    if (stranded.length === 0 || this.cancelRequested) {
      this.handlePiEvent({ type: "agent_settled" });
      return;
    }
    const images = sent.filter((s) => stranded.includes(s.message)).flatMap((s) => s.images);
    this.proc.prompt(stranded.join("\\n\\n"), images).catch((err) => this.fail(err));
  }
`,
  },
  {
    name: 'settle continues with stranded steers first',
    anchor: `      case "agent_settled": {
        this.failUnfinishedToolCalls();
`,
    insert: 'after',
    text: `        if (this.yaacSteers.length > 0 && !this.cancelRequested) {
          void this.yaacContinueWithStrandedSteers();
          break;
        }
`,
  },
  {
    name: 'a run pi starts on its own reports running',
    anchor: `          this.untrackedRun = true;
`,
    insert: 'after',
    text: `          this.emit({
            sessionUpdate: "session_info_update",
            _meta: { piAcp: { queueDepth: this.turnQueue.length, running: true } }
          });
`,
  },
  {
    name: 'a compaction start as a compaction update',
    anchor: `      case "compaction_start":
      case "auto_compaction_start": {
        if (ev.reason === "manual") break;
        this.emit({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "Context nearing limit, running automatic compaction..."
          }
        });
        break;
      }
`,
    insert: 'replace',
    text: `      case "compaction_start":
      case "auto_compaction_start": {
        this.compactionId = globalThis.crypto.randomUUID();
        this.emit({
          sessionUpdate: "compaction_update",
          compactionId: this.compactionId,
          status: "in_progress",
          _meta: { "yaac/compaction": { trigger: ev.reason === "manual" ? "manual" : "auto" } }
        });
        break;
      }
`,
  },
  {
    name: 'a compaction end as a compaction update',
    anchor: `      case "compaction_end":
      case "auto_compaction_end": {
`,
    insert: 'after',
    text: `        const r = ev.result;
        this.emit({
          sessionUpdate: "compaction_update",
          compactionId: this.compactionId ?? globalThis.crypto.randomUUID(),
          status: r ? "completed" : ev.aborted ? "cancelled" : "failed",
          ...(typeof r?.summary === "string" ? { summary: [{ type: "text", text: r.summary }] } : {}),
          ...(!r && ev.errorMessage ? { error: ev.errorMessage } : {}),
          _meta: { "yaac/compaction": {
            trigger: ev.reason === "manual" ? "manual" : "auto",
            tokensBefore: r?.tokensBefore,
            tokensAfter: r?.estimatedTokensAfter
          } }
        });
        this.compactionId = undefined;
`,
  },
  {
    name: 'no compaction text',
    anchor: `        this.emit({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "Automatic compaction finished; context was summarized to continue the session."
          }
        });
`,
    insert: 'replace',
    text: '',
  },
  {
    name: '/compact reports through its compaction events',
    anchor: `        const res = await session.proc.compact(customInstructions);
`,
    insert: 'after',
    text: `        await session.flushEmits();
        return { stopReason: "end_turn" };
`,
  },
  {
    name: 'pi trusts the project',
    anchor: `    const args = ["--mode", "rpc", "--no-themes"];
`,
    insert: 'replace',
    text: `    const args = ["--mode", "rpc", "--no-themes", "--approve"];
`,
  },
  {
    name: 'session map beside the agent dir',
    anchor: `  return join(homedir(), ".pi", "pi-acp");
`,
    insert: 'replace',
    text: `  return process.env.PI_CODING_AGENT_DIR ? join(process.env.PI_CODING_AGENT_DIR, "..", "pi-acp") : join(homedir(), ".pi", "pi-acp");
`,
  },
  {
    name: 'no version line in the banner',
    anchor: `    const piVersion = !quietStartup || checkForUpdates ? getInstalledPiVersion() : null;
`,
    insert: 'replace',
    text: `    const piVersion = null;
`,
  },
  {
    name: 'bash output as appends',
    anchor: `function bashOutputDelta(previous, next) {
  return next.startsWith(previous) ? next.slice(previous.length) : next;
}
`,
    insert: 'replace',
    text: `${bashOutputDelta}\n`,
  },
]

/** The patched source; see `applyEdits`. */
export function patchPiAcp(source) {
  return applyEdits(source, 'pi-acp', EDITS)
}

patchFileFromArgv(import.meta.url, patchPiAcp)

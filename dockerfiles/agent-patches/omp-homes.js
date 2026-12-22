/**
 * Puts a wrapper in front of omp's release binary (the pinned release, see
 * `AGENT_CLIS.omp`) and unpacks the binary's native add-on beside it.
 *
 *   node omp-homes.js <prefix>/lib/omp/omp
 *
 * Run by `dockerfiles/Dockerfile.tools` and by the containerless driver's
 * install, right after the binary is downloaded. The wrapper goes at
 * `<prefix>/bin/omp`. Bump the patch's `revision` in
 * `@yaac/shared/tool-install` whenever the wrapper changes.
 *
 * omp reads pi's home variables, `PI_CODING_AGENT_DIR` and
 * `PI_CODING_AGENT_SESSION_DIR`, which a yaac workspace sets to pi's homes.
 * The workspace names omp's agent dir `YAAC_OMP_AGENT_DIR`, and the wrapper
 * hands it to omp under pi's name and drops pi's session dir, so omp keeps
 * its logs under its agent dir, the one place its acp server looks for a
 * conversation to load. Outside a workspace it changes nothing.
 *
 * The binary embeds its native add-on (about 170 MB) and unpacks it into
 * `PI_NATIVES_DIR` (default `~/.omp/natives`, the project's shared omp home
 * in a pod) at the start of most commands, which takes seconds the first
 * time. The wrapper points that variable at `natives/` beside the binary,
 * and this script unpacks the add-on there. A pod runs at another uid than
 * the build, and omp then cannot unpack into the image's dir (it sets the
 * dir's times, which only the owner may), so the add-on must already be
 * there (docs/arbitrary-uid-images.md). omp also downloads uncommon
 * tree-sitter grammars into `natives/grammars` on demand, which is why the
 * dir stays group-writable.
 *
 * Whatever runs `omp` from PATH gets the wrapper: yaac's launches, acpd, a
 * terminal, and omp's own subprocesses and subagents, which inherit what it
 * exported. Running the binary directly bypasses it and gets pi's homes,
 * and so would anything after an `omp update`, which replaces the `omp` on
 * PATH (the wrapper) with a downloaded binary; yaac's launches turn
 * auto-update off.
 *
 * The wrapper finds omp relative to itself, since the containerless install
 * renames the prefix it runs in once the patch is done.
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** The wrapper's text, for a `bin/omp` beside the `lib/omp/` that holds
 *  the binary. */
export const OMP_WRAPPER = `#!/bin/sh
# Written by yaac (dockerfiles/agent-patches/omp-homes.js): hands omp the
# agent dir a yaac workspace names for it under pi's variable, which omp
# reads, drops pi's session dir, and points omp at the native add-on
# unpacked beside it.
[ -z "\${YAAC_OMP_AGENT_DIR:-}" ] || export PI_CODING_AGENT_DIR="$YAAC_OMP_AGENT_DIR"
[ -z "\${YAAC_OMP_AGENT_DIR:-}" ] || unset PI_CODING_AGENT_SESSION_DIR
case $0 in /*) omp=\${0%/*}/../lib/omp ;; *) omp=$PWD/\${0%/*}/../lib/omp ;; esac
export PI_NATIVES_DIR="$omp/natives"
exec "$omp/omp" "$@"
`

/**
 * Write the wrapper over `<prefix>/bin/omp` for the binary at
 * `<prefix>/lib/omp/omp`, and unpack the add-on through it. Everything is
 * group-writable like the rest of the image (docs/arbitrary-uid-images.md).
 * `config list` is a cheap command that loads the add-on (`--help` and
 * `--version` do not); it runs under a scratch HOME, since omp writes logs
 * and caches there.
 */
export function installOmpWrapper(binary) {
  const bin = path.join(path.dirname(binary), '..', '..', 'bin', 'omp')
  fs.mkdirSync(path.dirname(bin), { recursive: true })
  fs.rmSync(bin, { force: true })
  fs.writeFileSync(bin, OMP_WRAPPER, { mode: 0o775 })
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yaac-omp-home-'))
  try {
    execFileSync(bin, ['config', 'list'], { env: { ...process.env, HOME: home }, stdio: ['ignore', 'ignore', 'pipe'] })
  } catch (err) {
    throw new Error(`omp config list failed: ${String(err.stderr ?? '').trim() || err.message}`)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
  const natives = path.join(path.dirname(binary), 'natives')
  const files = fs.existsSync(natives) ? fs.readdirSync(natives, { recursive: true, encoding: 'utf8' }) : []
  if (!files.some((f) => f.endsWith('.node'))) throw new Error(`omp unpacked no native add-on into ${natives}`)
  for (const file of ['', ...files].map((f) => path.join(natives, f))) {
    fs.chmodSync(file, fs.statSync(file).mode | 0o020)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const binary = process.argv[2]
  if (binary === undefined || !binary.endsWith(`${path.sep}lib${path.sep}omp${path.sep}omp`)) {
    console.error(`usage: node ${process.argv[1]} <prefix>/lib/omp/omp`)
    process.exit(2)
  }
  installOmpWrapper(path.resolve(binary))
}

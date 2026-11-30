// Spike 31: a fake of the API for tests, Connect style: an implementation of
// the generated service served by an in-memory router transport (no socket),
// and the ordinary generated client on that transport.
import { createRouterTransport, createClient } from "@connectrpc/connect";
import { Pamir } from "./gen-connect/pamir_pb";

export const transport = createRouterTransport(({ service }) => {
  service(Pamir, {
    whoAmI: () => ({ caller: "pod ns1/fake", connection: "0" }),
    listPods: (req) => ({ pods: [{ namespace: req.namespace, id: "p1", phase: "Running" }] }),
    async *watch() { yield { seq: 1n, kind: "tick", pod: "fake" }; },
  });
});

async function main() {
  const c = createClient(Pamir, transport);
  console.log("Connect fake:", JSON.stringify(await c.whoAmI({})));
  for await (const e of c.watch({})) console.log("  watch event", e.seq, e.pod);
}
if (process.argv[1]?.endsWith("fake-connect.js")) main();

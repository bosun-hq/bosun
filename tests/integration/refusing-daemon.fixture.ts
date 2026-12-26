/** What an app with another signature sees of a daemon up to 0.1.4-rc.10: it is there, and hangs up at once. */
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

const [home, run] = process.argv.slice(2) as [string, string];
const paths = [join(home, `editor-${process.pid}.sock`), join(run, "local-relay.sock")];
const record = join(home, "bosund.pid");
for (const path of paths) {
  rmSync(path, { force: true });
  await new Promise<void>(done => createServer(socket => socket.destroy()).listen(path, done));
  chmodSync(path, 0o600);
}
writeFileSync(record, JSON.stringify({ pid: process.pid }), { mode: 0o600 });
process.on("SIGTERM", () => {
  for (const path of [...paths, record]) rmSync(path, { force: true });
  process.exit(0);
});
console.log("ready");

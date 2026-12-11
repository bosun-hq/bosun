// The golden snapshot's process: stand in for nsh, collect what the client decides per runtime, print it as JSON.
import { install } from "./render";

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
Date.now = () => NOW;
install();
const { collect } = await import("./collect");
await Bun.write(Bun.stdout, JSON.stringify(await collect(NOW)));
process.exit(0);

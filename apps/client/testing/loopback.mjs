// Runs NoRemoteFetch.test.tsx against a loopback listener (review of #115):
//   bun testing/loopback.mjs            (from apps/client)
// The listener (127.0.0.1:47913) answers every request with a 1×1 PNG and remembers its path;
// GET /__seen returns the paths seen so far. The test's probe app renders message content that
// points here, then asks /__seen. nsh test engines have no network or processes of their own,
// so the listener lives in this Bun process and the test runs on the macOS host.
const PORT = 47913;
const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
const seen = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/__seen") return Response.json(seen);
    seen.push(path);
    return new Response(png, { headers: { "content-type": "image/png" } });
  },
});
const run = Bun.spawn(["nsh", "test", "NoRemoteFetch.test.tsx", "--target", "macos"], { stdout: "inherit", stderr: "inherit" });
const code = await run.exited;
server.stop(true);
console.log(`listener saw: ${JSON.stringify(seen)}`);
process.exit(code);

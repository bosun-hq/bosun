// The loopback server that a debug build talks to in the app's tests. It prints its address.
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request, server) {
    const { pathname } = new URL(request.url);
    const [cookie, origin] = [request.headers.get("Cookie"), request.headers.get("Origin")];
    if (pathname === "/ws") return server.upgrade(request, { data: { origin } }) ? undefined : new Response(null, { status: 400 });
    if (pathname === "/sign-in") return new Response("ok", { headers: { "Set-Cookie": "session=test; Path=/; HttpOnly; Max-Age=600" } });
    if (pathname === "/redirect") return Response.redirect("/echo", 302);
    if (pathname === "/v0/auth/providers") return Response.json({ email: true, google: true, github: true });
    if (pathname === "/v0/auth/oauth/start") return new Response("<h1>Test provider</h1>", { headers: { "Content-Type": "text/html" } });
    if (pathname === "/v0/auth/oauth/poll") return Response.json({ status: "pending" }, { status: 202 });
    return Response.json({ method: request.method, cookie, origin, body: await request.text() });
  },
  websocket: {
    data: {} as { origin: string | null },
    message(socket, text) {
      if (text === "close") socket.close(4001, "done");
      else socket.send(JSON.stringify({ origin: socket.data.origin, text: String(text) }));
    },
  },
});
console.log(server.url.host);

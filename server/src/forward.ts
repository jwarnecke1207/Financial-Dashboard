// Forwarding mode (FORWARD_TO=https://new.server): this server stops serving its own data and stops checking the inbox. Every request
// (the web pages, the API, the phone app, uploads and downloads) is passed through to the new server and its answer is
// sent back unchanged, so the old address keeps working after the move without rebuilding the phone app.
import http from "http";
import https from "https";

export function startForwarding(target: string) {
  const to = new URL(target);
  const lib = to.protocol === "https:" ? https : http;
  const port = Number(process.env.PORT || 4000);
  http.createServer((req, res) => {
    if (req.url === "/forward-health") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ ok: true, forwardingTo: to.origin })); }
    const headers = { ...req.headers, host: to.host };
    delete headers.connection;
    const out = lib.request({ protocol: to.protocol, hostname: to.hostname, port: to.port || undefined, method: req.method, path: req.url, headers, timeout: 10 * 60 * 1000 }, (r) => {
      const back = { ...r.headers };
      delete back.connection; delete back["keep-alive"];
      res.writeHead(r.statusCode || 502, back);
      r.pipe(res);
    });
    out.on("timeout", () => out.destroy(new Error("timed out")));
    out.on("error", (e) => {
      console.log(`Forwarding ${req.method} ${req.url} failed: ${e.message}`);
      if (!res.headersSent) { res.writeHead(502, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "The dashboard server could not be reached. Try again in a minute." })); }
      else res.destroy();
    });
    req.pipe(out);
  }).listen(port, () => console.log(`Forwarding mode: every request on port ${port} goes to ${to.origin}`));
}

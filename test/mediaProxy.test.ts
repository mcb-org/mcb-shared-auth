import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { errorHandler, mediaProxy } from "../index";

type Seen = {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
  body: string;
};
let seen: Seen[] = [];
let media: http.Server;
let client: http.Server;
let base: string;
let mediaUrl: string;

before(async () => {
  media = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      });
      res.writeHead(req.method === "POST" ? 201 : 200, {
        "content-type": "application/json",
      });
      res.end('{"success":true}');
    });
  });
  await new Promise<void>((r) => media.listen(0, "127.0.0.1", r));
  mediaUrl = `http://127.0.0.1:${(media.address() as AddressInfo).port}`;

  const app = express();
  app.use(express.json());
  app.use("/api/v1/hrm/media", mediaProxy(mediaUrl));
  app.use(errorHandler);
  client = http.createServer(app);
  await new Promise<void>((r) => client.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(client.address() as AddressInfo).port}/api/v1/hrm/media`;
});

after(() => {
  media.closeAllConnections();
  media.close();
  client.closeAllConnections();
  client.close();
});

test("forwards the media API unchanged, with the caller's token and query", async () => {
  seen = [];
  const res = await fetch(`${base}/files?purpose=DRIVER_LICENSE&page=2`, {
    headers: { authorization: "Bearer user-token" },
  });
  assert.equal(res.status, 200);
  assert.equal(
    seen[0].url,
    "/api/v1/media/files?purpose=DRIVER_LICENSE&page=2",
  );
  assert.equal(seen[0].headers.authorization, "Bearer user-token");

  const created = await fetch(`${base}/files`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer t" },
    body: JSON.stringify({ purpose: "PROFILE_PHOTO" }),
  });
  assert.equal(created.status, 201);
  assert.equal(seen[1].method, "POST");
  assert.deepEqual(JSON.parse(seen[1].body), { purpose: "PROFILE_PHOTO" });

  for (const path of [
    "/purposes",
    "/files/abc-123",
    "/files/abc-123/complete",
    "/files/abc-123/download",
  ]) {
    const method = path.endsWith("complete") ? "POST" : "GET";
    assert.equal(
      (await fetch(`${base}${path}`, { method })).status < 300,
      true,
      path,
    );
  }
  assert.equal(
    (await fetch(`${base}/files/abc`, { method: "DELETE" })).status,
    200,
  );
});

test("nothing outside the media API is reachable through it", async () => {
  seen = [];
  for (const [method, path] of [
    ["GET", "/internal/v1/x"],
    ["GET", "/files/../../internal"],
    ["GET", "/files/a%2F..%2Fx"],
    ["GET", "/api-docs"],
    ["PUT", "/files/abc"],
    ["GET", "/files/abc/other"],
  ]) {
    const res = await fetch(`${base}${path}`, { method });
    assert.equal(res.status, 404, `${method} ${path}`);
  }
  assert.equal(seen.length, 0);
});

test("an unreachable media service is a plain 502", async () => {
  const app = express();
  app.use("/m", mediaProxy("http://127.0.0.1:1"));
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const res = await fetch(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}/m/purposes`,
  );
  assert.equal(res.status, 502);
  assert.ok(!(await res.text()).includes("127.0.0.1"));
  server.close();
});

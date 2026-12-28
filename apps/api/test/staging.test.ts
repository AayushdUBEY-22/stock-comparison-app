import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { InMemoryStore } from "../src/store.js";

/** Phase 6 single-service staging mode: API serves the built web UI. */
describe("single-service static web serving (SERVE_STATIC_WEB=1)", () => {
  const root = mkdtempSync(join(tmpdir(), "sca-web-"));
  const dist = join(root, "dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>SCA</title><div id=root></div>");
  writeFileSync(join(dist, "assets", "app-abc123.js"), "console.log(1)");
  writeFileSync(join(root, "secret.txt"), "should-not-leak-via-traversal"); // OUTSIDE dist

  let app: ReturnType<typeof buildApp>;
  beforeAll(async () => {
    process.env.SERVE_STATIC_WEB = "1";
    process.env.WEB_DIST_DIR = dist;
    app = buildApp(new InMemoryStore());
    await app.ready();
  });
  afterAll(async () => {
    delete process.env.SERVE_STATIC_WEB;
    delete process.env.WEB_DIST_DIR;
    await app.close();
  });

  it("serves index.html at / with web CSP and no-cache", async () => {
    const r = await app.inject({ method: "GET", url: "/" });
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain("<title>SCA</title>");
    expect(r.headers["content-type"]).toContain("text/html");
    expect(r.headers["cache-control"]).toBe("no-cache");
    expect(r.headers["content-security-policy"]).toContain("style-src 'self' 'unsafe-inline'");
  });

  it("serves hashed assets immutable", async () => {
    const r = await app.inject({ method: "GET", url: "/assets/app-abc123.js" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toContain("text/javascript");
    expect(r.headers["cache-control"]).toContain("immutable");
  });

  it("SPA fallback for client routes", async () => {
    const r = await app.inject({ method: "GET", url: "/portfolio" });
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain("<title>SCA</title>");
  });

  it("API 404s stay JSON, never SPA HTML", async () => {
    const r = await app.inject({ method: "GET", url: "/api/v1/nope" });
    expect(r.statusCode).toBe(404);
    expect(r.json().error.code).toBe("not_found");
    expect(r.headers["content-security-policy"]).toBe("default-src 'self'; frame-ancestors 'none'");
  });

  it("path traversal cannot escape dist", async () => {
    for (const url of ["/../secret.txt", "/%2e%2e/secret.txt", "/assets/../../secret.txt"]) {
      const r = await app.inject({ method: "GET", url });
      expect(r.body).not.toContain("should-not-leak");
    }
  });

  it("healthz still works alongside static serving", async () => {
    const r = await app.inject({ method: "GET", url: "/healthz" });
    expect(r.statusCode).toBe(200);
    expect(r.json().ok).toBe(true);
  });
});

describe("static serving off by default (compose/nginx topology unchanged)", () => {
  it("GET / is 404 JSON when SERVE_STATIC_WEB unset", async () => {
    delete process.env.SERVE_STATIC_WEB;
    const app = buildApp(new InMemoryStore());
    await app.ready();
    const r = await app.inject({ method: "GET", url: "/" });
    expect(r.statusCode).toBe(404);
    await app.close();
  });
});

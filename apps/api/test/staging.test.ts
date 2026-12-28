import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  // No og-image.png in dist: the API route serves it from base64 (og-image.ts)
  // and must win over the SPA fallback even in single-service mode.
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

  it("serves /og-image.png as image/png (API route wins over SPA fallback)", async () => {
    const r = await app.inject({ method: "GET", url: "/og-image.png" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toContain("image/png");
    expect(r.headers["cache-control"]).toContain("public");
    // PNG magic bytes + full original size (base64-embedded, og-image.ts)
    expect([...r.rawPayload.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(r.rawPayload.length).toBe(96773);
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

describe("social preview meta (LinkedIn/X link card)", () => {
  it("apps/web/index.html carries OG + Twitter tags with absolute image URL", () => {
    const html = readFileSync(join(process.cwd(), "apps/web/index.html"), "utf8");
    for (const needle of [
      'property="og:title"', 'property="og:description"', 'property="og:type" content="website"',
      'property="og:url" content="https://stock-comparison-app-staging.onrender.com/"',
      'property="og:image" content="https://stock-comparison-app-staging.onrender.com/og-image.png"',
      'name="twitter:card" content="summary_large_image"',
      'name="twitter:image" content="https://stock-comparison-app-staging.onrender.com/og-image.png"',
      'name="description"', 'name="theme-color"',
    ]) expect(html).toContain(needle);
  });

  it("og image ships as base64 text (no binary in repo), decodes to the PNG", async () => {
    // Binary cannot travel through the UTF-8 GitHub snapshot tool, so the
    // image lives in apps/api/src/og-image.ts and the API serves it.
    expect(existsSync(join(process.cwd(), "apps/web/public/og-image.png"))).toBe(false);
    const { OG_IMAGE_BASE64 } = await import("../src/og-image.js");
    const png = Buffer.from(OG_IMAGE_BASE64, "base64");
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(png.length).toBe(96773);
  });

  it("GET /og-image.png works without single-service mode too (compose/API-only)", async () => {
    delete process.env.SERVE_STATIC_WEB;
    const app = buildApp(new InMemoryStore());
    await app.ready();
    const r = await app.inject({ method: "GET", url: "/og-image.png" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toContain("image/png");
    expect(r.rawPayload.length).toBe(96773);
    await app.close();
  });
});

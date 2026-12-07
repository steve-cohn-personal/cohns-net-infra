// The site's CloudFront viewer-request function (terraform/modules/static-site/functions/
// viewer-request.js), rendered the way Terraform's templatefile() renders it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SRC = readFileSync(new URL("../../../terraform/modules/static-site/functions/viewer-request.js", import.meta.url), "utf8");

function load(canonicalHost) {
  const placeholders = SRC.match(/\$\{[^}]*\}|%\{/g) ?? [];
  assert.deepEqual(placeholders, ["${canonical_host}"], "templatefile would substitute more than canonical_host");
  const code = SRC.replace("${canonical_host}", canonicalHost);
  return new Function(`${code}\nreturn handler;`)();
}

const req = (host, uri, querystring = {}) => ({ request: { uri, querystring, headers: host ? { host: { value: host } } : {} } });

test("non-canonical hosts 301 to the canonical host, keeping path and query", () => {
  const handler = load("steve.cohns.net");
  for (const host of ["cohns.net", "www.cohns.net", "WWW.Cohns.Net"]) {
    const res = handler(req(host, "/recipes/recipe.html", { slug: { value: "creme-brulee" } }));
    assert.equal(res.statusCode, 301, host);
    assert.equal(res.headers.location.value, "https://steve.cohns.net/recipes/recipe.html?slug=creme-brulee");
  }
});

test("redirect keeps repeated keys and valueless keys", () => {
  const res = load("steve.cohns.net")(req("cohns.net", "/", {
    a: { value: "1", multiValue: [{ value: "1" }, { value: "2" }] },
    flag: { value: "" },
  }));
  assert.equal(res.headers.location.value, "https://steve.cohns.net/?a=1&a=2&flag");
});

test("redirect happens before the index rewrite", () => {
  const res = load("steve.cohns.net")(req("www.cohns.net", "/foodie/"));
  assert.equal(res.headers.location.value, "https://steve.cohns.net/foodie/");
});

test("the canonical host is served, with directory-index rewriting", () => {
  const handler = load("steve.cohns.net");
  assert.equal(handler(req("steve.cohns.net", "/")).uri, "/index.html");
  assert.equal(handler(req("steve.cohns.net", "/recipes/")).uri, "/recipes/index.html");
  assert.equal(handler(req("steve.cohns.net", "/recipes/creme-brulee")).uri, "/recipes/creme-brulee/index.html");
  assert.equal(handler(req("steve.cohns.net", "/css/main.css")).uri, "/css/main.css");
});

test("no canonical host (dev/stage) never redirects", () => {
  const handler = load("");
  assert.equal(handler(req("dev.cohns.net", "/foodie/")).uri, "/foodie/index.html");
  assert.equal(handler(req("", "/x.js")).uri, "/x.js");
});

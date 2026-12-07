// site/js/recipes-merge.js: how the /recipes/ page folds the live API list into the static
// index it was built with. The file is a browser IIFE that hangs itself off window, like md.js.
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { buildListIndex, SLUG_RE } from "../lib.mjs";

globalThis.window = globalThis.window || {};
await import(fileURLToPath(new URL("../../../site/js/recipes-merge.js", import.meta.url)));
const { mergeIndex, SLUG_RE: CLIENT_SLUG_RE } = globalThis.window.cohnsRecipesMerge;

const recipe = (slug, title, extra = {}) => ({
  slug, title, summary: `${title} summary`, notes: null, servings: 4, video_key: null,
  ingredients: ["1 cup thing"], steps: ["Do it."], category: "Desserts", cuisine: null, difficulty: "Easy",
  hero_image_url: null, ...extra,
});

// What the build embeds today: sorted by title, then slimmed.
const built = (recipes, categories = ["Breads", "Desserts"]) =>
  buildListIndex([...recipes].sort((a, b) => a.title.localeCompare(b.title)), categories);

const STATIC = [recipe("apple-pie", "Apple Pie"), recipe("focaccia", "Focaccia", { category: "Breads", cuisine: "Italian" }), recipe("tiramisu", "Tiramisu", { cuisine: "Italian" })];

test("slug rule matches the build's", () => {
  assert.equal(CLIENT_SLUG_RE.source, SLUG_RE.source);
});

test("nothing new: returns null so the page is left alone", () => {
  const idx = built(STATIC);
  assert.equal(mergeIndex(idx, STATIC), null);
  assert.equal(mergeIndex(idx, [...STATIC].reverse()), null);
});

test("a recipe published since the deploy is added, slotted in by title, in the static shape", () => {
  const idx = built(STATIC);
  const out = mergeIndex(idx, [...STATIC, recipe("brownies", "Brownies", { servings: 12, video_key: "lessons/b" })]);
  assert.deepEqual(out.added, ["brownies"]);
  assert.deepEqual(out.recipes.map((r) => r.slug), ["apple-pie", "brownies", "focaccia", "tiramisu"]);
  // Same fields buildListIndex embeds, nothing more (no servings/video_key).
  const fresh = out.recipes[1];
  assert.deepEqual(Object.keys(fresh).sort(), Object.keys(idx.recipes[0]).sort());
  assert.equal(fresh.notes, "");
});

test("static entries are kept as built, in their order, even when the live copy differs", () => {
  const idx = built(STATIC);
  const live = [recipe("apple-pie", "Apple Pie (renamed)"), recipe("zucchini-bread", "Zucchini Bread", { category: "Breads" })];
  const out = mergeIndex(idx, live);
  assert.equal(out.recipes[0], idx.recipes[0]); // same object, untouched
  assert.equal(out.recipes[0].title, "Apple Pie");
  assert.deepEqual(out.recipes.map((r) => r.slug), ["apple-pie", "focaccia", "tiramisu", "zucchini-bread"]);
});

test("deletions/unpublishes never remove a static card: a short live list adds nothing and removes nothing", () => {
  const idx = built(STATIC);
  assert.equal(mergeIndex(idx, [STATIC[0]]), null);
  const out = mergeIndex(idx, [recipe("new-one", "New One")]);
  assert.deepEqual(out.recipes.map((r) => r.slug), ["apple-pie", "focaccia", "new-one", "tiramisu"]);
});

test("does not mutate the static index it was given", () => {
  const idx = built(STATIC);
  const before = JSON.stringify(idx);
  mergeIndex(idx, [recipe("new-one", "New One", { category: "Brand New", cuisine: "Thai" })]);
  assert.equal(JSON.stringify(idx), before);
});

test("an unknown category is appended to the order; new cuisines join the sorted list", () => {
  const out = mergeIndex(built(STATIC), [
    recipe("pad-thai", "Pad Thai", { category: "Noodles", cuisine: "Thai" }),
    recipe("crepes", "Crepes", { category: "Desserts", cuisine: "French" }),
  ]);
  assert.deepEqual(out.categories, ["Breads", "Desserts", "Noodles"]);
  assert.deepEqual(out.cuisines, ["French", "Italian", "Thai"]);
});

test("junk in the live list is ignored, and a duplicate slug is added once", () => {
  const live = [
    null, "x", 42, {}, { slug: "no-title" }, { slug: "x", title: "   " },
    { slug: "../etc", title: "Bad slug" }, { slug: "Upper", title: "Bad slug" },
    recipe("good", "Good"), recipe("good", "Good again"),
  ];
  const out = mergeIndex(built(STATIC), live);
  assert.deepEqual(out.added, ["good"]);
  assert.equal(out.recipes.filter((r) => r.slug === "good").length, 1);
});

test("non-string fields from the API are normalised rather than trusted", () => {
  const out = mergeIndex(built(STATIC), [{ slug: "odd", title: "Odd", summary: 7, ingredients: "flour", steps: ["Mix.", 3], category: 5 }]);
  const r = out.recipes.find((x) => x.slug === "odd");
  assert.equal(r.summary, "");
  assert.deepEqual(r.ingredients, []);
  assert.deepEqual(r.steps, ["Mix."]);
  assert.equal(r.category, null);
});

test("anything that isn't a list (an error body, null) is not merged", () => {
  const idx = built(STATIC);
  assert.equal(mergeIndex(idx, { detail: "Internal Server Error" }), null);
  assert.equal(mergeIndex(idx, null), null);
  assert.equal(mergeIndex(idx, []), null);
  assert.equal(mergeIndex(null, STATIC), null);
});

// Merge the live recipe list into the static index the /recipes/ page was built with.
//
// The list page paints from an index embedded at deploy time (scripts/static-recipes), so a
// recipe published in /admin since the last deploy has no card. recipes.js fetches the live
// list in the background and hands it to mergeIndex(); this file holds no I/O and no DOM so
// the rules below are unit-tested (scripts/static-recipes/test/recipes-merge.test.mjs).
//
// Policy:
//  - ADD a live recipe only if its slug is not in the static index.
//  - NEVER remove or edit a static entry. The static card links to a pre-rendered page that
//    still exists until the next deploy, and a live list that is short or wrong (a partial
//    response, a bad migration, a sample) must not be able to take good cards off the page.
//    An unpublish or a title change shows up at the next deploy, as before.
//  - Ignore anything that doesn't look like a recipe (no valid slug, no title), and duplicates.
//  - Keep the static order; slot each new recipe in by title, matching the build's sort.
//  - A new recipe's unknown category is appended to the category order (so it gets its own
//    section, after the known ones); new cuisines join the sorted cuisine list.
//
// Returns null when there is nothing to add, so the caller can leave the page alone.

(function () {
  "use strict";

  // Same rule as SLUG_RE in scripts/static-recipes/lib.mjs (the test pins them together).
  var SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

  function str(v) { return typeof v === "string" ? v : ""; }
  function list(v) { return Array.isArray(v) ? v.filter(function (s) { return typeof s === "string"; }) : []; }

  // The fields the list page uses, in the shape buildListIndex() embeds.
  function slim(r) {
    return {
      slug: r.slug,
      title: r.title,
      summary: str(r.summary),
      notes: str(r.notes),
      ingredients: list(r.ingredients),
      steps: list(r.steps),
      category: str(r.category) || null,
      cuisine: str(r.cuisine) || null,
      difficulty: str(r.difficulty) || null,
      hero_image_url: str(r.hero_image_url) || null,
    };
  }

  function usable(r) {
    return r && typeof r === "object" && typeof r.slug === "string" && SLUG_RE.test(r.slug)
      && typeof r.title === "string" && r.title.trim() !== "";
  }

  function mergeIndex(index, live) {
    if (!index || !Array.isArray(index.recipes) || !Array.isArray(live)) return null;

    var known = {};
    index.recipes.forEach(function (r) { known[r.slug] = true; });

    var added = [];
    live.forEach(function (r) {
      if (!usable(r) || known[r.slug]) return;
      known[r.slug] = true;
      added.push(slim(r));
    });
    if (!added.length) return null;

    var recipes = index.recipes.slice();
    added.forEach(function (r) {
      var at = 0;
      while (at < recipes.length && recipes[at].title.localeCompare(r.title) <= 0) at++;
      recipes.splice(at, 0, r);
    });

    var categories = Array.isArray(index.categories) ? index.categories.slice() : [];
    added.forEach(function (r) {
      if (r.category && categories.indexOf(r.category) === -1) categories.push(r.category);
    });

    var cuisines = Array.isArray(index.cuisines) ? index.cuisines.slice() : [];
    added.forEach(function (r) {
      if (r.cuisine && cuisines.indexOf(r.cuisine) === -1) cuisines.push(r.cuisine);
    });
    cuisines.sort();

    return {
      recipes: recipes,
      categories: categories,
      cuisines: cuisines,
      added: added.map(function (r) { return r.slug; }),
    };
  }

  window.cohnsRecipesMerge = { mergeIndex: mergeIndex, SLUG_RE: SLUG_RE };
})();

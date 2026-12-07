# Static recipe pages

`/recipes/` used to render entirely in the browser, so crawlers and link-preview bots saw
"Loading…". The deploy now pre-renders one crawlable page per recipe.

```
Aurora ──► GET api.cohns.net/recipes (public) ──► scripts/static-recipes/build.mjs ──► dist/site ──► S3
                                                          site/ is copied in first ──┘
```

## What gets built (into `dist/site`, gitignored)

| Output | Notes |
|---|---|
| `recipes/<slug>/index.html` | Full recipe in HTML (no JS needed), unique title/description, canonical, OG + Twitter tags, `Recipe` JSON-LD (+ nested `VideoObject`) |
| `recipes/index.html` | The tracked shell with the list pre-rendered between `<!--static:list-->` markers; `recipes.js` still layers search/filters on top |
| `sitemap.xml` | `/`, `/foodie/`, `/recipes/`, every recipe, `/classes/`. Never `/family/` |
| `robots.txt` | The tracked `site/robots.txt` in prod; the `Sitemap:` line is dropped in dev/stage |

Directory URLs (`/recipes/<slug>/` → `index.html`) are handled by the CloudFront viewer-request
function, `terraform/modules/static-site/functions/viewer-request.js`.

**One host.** Prod's distribution answers on `cohns.net`, `www.cohns.net` and `steve.cohns.net`;
the same function 301s the first two to `steve.cohns.net` (path and query kept), set by
`canonical_host` in `live/site`. Before that, all three served identical pages, and Search Console
reported `/foodie/` as "Duplicate without user-selected canonical" and didn't know the
steve.cohns.net home page at all. Every URL in the sitemap must also carry a matching
`rel="canonical"`; `check.mjs` fails the build if one doesn't, so a new hub page in `site/` needs one.
The function's tests are in `scripts/static-recipes/test/viewer-request.test.mjs`.

## Rules the build enforces

- **Fails** if a recipe has no name, no ingredients or no steps, a bad slug, or a duplicate slug; or if the API returns nothing.
- **Warns** (does not fail) when a recipe has no image. Google withholds the rich result for those
  pages, but they are still worth indexing. Image = hero photo, else the lesson video's poster frame.
  `check.mjs --require-image` makes it strict.
- Fields with no data are omitted from the JSON-LD, never guessed. Not in the API today:
  prep/cook/total time, `datePublished`, video `uploadDate`, gear. The generator already reads
  `prep_minutes`, `cook_minutes`, `total_minutes`, `created_at`, `updated_at` and `gear`
  (`[{name, url, note}]`) if the API starts returning them.
- Dev and stage pages are `noindex` and show the empty gear/signup slots for layout review. In prod
  those slots stay hidden until there is data (gear) or a form action (signup).

## The build depends on a database that sleeps

Since #77 Aurora Serverless scales to zero and pauses after 5 idle minutes. Prod takes 7-12
requests an hour, so **the build's first API call usually lands on a cold database.** A resume
has been measured at 10.5s and at 15.8s; if one outlasts the ALB's 60s idle timeout the task
never answers and the ALB returns 504. Because the build refuses to publish an empty library,
that would fail a perfectly healthy deploy for no reason other than nobody having visited the
site recently.

`scripts/static-recipes/fetch.mjs` absorbs it: four attempts, 30s each, waiting 2s/8s/20s in
between (~150s worst case). The first attempt doubles as the wake-up call, which is why the
first backoff is short. 5xx, timeouts, connection errors and a body that stops mid-JSON are
retried; **4xx is not** — a moved route or a changed contract must fail in a second, not after
two and a half minutes. Every retry prints a `warning: GET ... failed (HTTP 504) — retrying in
2s (attempt 2 of 4)` line, so a deploy log says plainly that the database was cold rather than
hiding it.

`/recipes/categories` gets a shorter budget (two retries): by then the first call has woken the
database, and its fallback — deriving the list from the recipes themselves — is graceful, losing
only the category ordering set in `/admin`.

## Wiring the email signup

Set the repo/environment variable `EMAIL_SIGNUP_ACTION` to the provider's form POST URL and redeploy.
If the provider needs a `fetch()` instead of a form post, add its origin to `connect-src` in
`terraform/live/site/main.tf`.

## Freshness

Pages are as fresh as the last site deploy. A recipe published in `/admin` since then has no static
page yet; the list links it to the client-rendered `/recipes/recipe.html?slug=…` (which is `noindex`)
until the next deploy.

## Local use

```sh
node --test "scripts/static-recipes/test/*.test.mjs"          # unit tests
make build-site ENV=dev                           # build + validate into dist/site
(cd dist/site && python3 -m http.server 8765)     # look at it
```

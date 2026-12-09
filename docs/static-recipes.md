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

## Email signup (recipe newsletter)

In prod the "Get new recipes by email" form on every recipe page posts to the API's
`/newsletter/subscribe` (`site/js/newsletter.js`, a `fetch()` already allowed by `connect-src`). The
API mails through Amazon SES (`terraform/live/compute/ses.tf`, prod only). Dev and stage builds
show the form disabled for layout review. `EMAIL_SIGNUP_ACTION` overrides the URL for a build.

- Double opt-in: the confirmation email links to `/newsletter/confirm/?t=…`, a page that POSTs the
  token. It isn't a link straight to the API, so mail scanners that pre-fetch links can't confirm anyone.
- Every newsletter carries a one-click `List-Unsubscribe` header (RFC 8058, which Gmail and Yahoo
  require) that the mail client POSTs to the API directly, plus a footer link to
  `/newsletter/unsubscribe/?t=…`.
- Moderators send a published recipe to confirmed subscribers from `/admin/newsletter/`. A recipe
  that was already sent needs "send again". "Send a test to" mails one address and records nothing.
- Class signups and requests also email the person a confirmation, as well as notifying Steve via SNS.

## Freshness

Recipe pages are as fresh as the last site deploy. The `/recipes/` list catches up on its own:

1. It paints from the embedded index (`<!--static:data-->`) with no request, exactly as #79 made it.
2. After the window's `load` event, `recipes.js` fetches `GET <api>/recipes` once, in the
   background, with a 45s timeout (a cold Aurora resume is 10-20s; the ALB gives up at 60s).
3. `site/js/recipes-merge.js` adds any recipe whose slug isn't in the static index, slotted in by
   title. Its card has no static page yet, so `recipeHref` (via `STATIC_SLUGS`) links it to the
   client-rendered `/recipes/recipe.html?slug=…` (which is `noindex`) until the next deploy.
4. The list repaints only if something was added, keeping the search text, category chip, facets
   and the card at the top of the viewport where they were.

**Additions only.** A static card is never removed or edited by the refresh. A recipe unpublished
or renamed in `/admin` keeps its card, and its pre-rendered page, until the next deploy. That's
deliberate: a short or wrong live answer (a partial response, a bad migration, an error body)
must not be able to take correct cards off the page. Before #79, a failed fetch replaced the whole
list with the 7-recipe sample; the refresh never touches the sample, and a failure, a timeout, an
empty list or a non-list body leaves the page exactly as built.

**Cost.** Each refresh can wake Aurora, as every list view did before #79 (then with three calls,
now one). To keep that down, one answer is reused per tab for 10 minutes (`sessionStorage`, so
list → recipe → back doesn't call again), and crawlers and Lighthouse (`bot|crawler|spider|slurp|lighthouse`
in the user agent) skip it, since they index and measure the pre-rendered page anyway. The API
origin is already in the site CSP's `connect-src` (`local.api_origin` in `terraform/live/site/main.tf`).

The merge rules are unit-tested in `scripts/static-recipes/test/recipes-merge.test.mjs`.

## Local use

```sh
node --test "scripts/static-recipes/test/*.test.mjs"          # unit tests
make build-site ENV=dev                           # build + validate into dist/site
(cd dist/site && python3 -m http.server 8765)     # look at it
```

# Explore mode: end to end tests from a live site

The design, and the command that implements it: `covergen explore` crawls a live
site, ranks the flows no spec covers, and generates, gates and writes an end to
end spec for each of the best ones.

covergen's whole gate rests on lcov: a candidate is kept when it strictly raises
line coverage. A web app behind a login has no such number for the thing that
actually breaks, which is a user flow. Explore mode replaces the measurement and
keeps the gate.

## The flow model

A **flow** is a route plus the interactive elements on it.

- **Route.** The pathname with query, hash and trailing slash dropped, and every
  segment that identifies one record (digits, a uuid, a long id) collapsed to
  `:id`. `/items/1` and `/items/2` are one flow, so a list of a thousand records
  costs one page and yields one target.
- **Elements.** Role and accessible name, the pair a Playwright spec addresses:
  `link "New item"`, `button "Save changes"`, `textbox "Card number"`. Each
  carries a `mutating` flag, true for a control inside a form and for any control
  whose name reads destructive (delete, revoke, deactivate, log out, reset).
- **Covered.** Some existing spec reaches the route, and every
  element on it is named by some `getByRole` in the specs. Anything less is
  uncovered, and the report says which half is missing. A spec reaches a route it
  opens with `page.goto`, and one it checks the page is on (below).

That definition is deliberately loose in the forgiving direction. A spec falsely
credited with a route costs one flow that never gets generated; a route falsely
called uncovered costs a duplicate spec, which the gate still has to pass.

### Which address checks count as reaching a page

A spec that clicks through to a page and then checks the address has been there.
`expect(page).toHaveURL(...)` and `page.waitForURL(...)` count when the address is
written in the call:

| In the spec | Counts as |
| --- | --- |
| `toHaveURL("/reports")`, `toHaveURL("/reports?tab=1")` | `/reports` |
| ``toHaveURL(`/items/${id}`)`` | `/items/:id` |
| `toHaveURL(/\/reports$/)`, a regex that is only a path | `/reports` |
| `toHaveURL(/^https?:\/\/[^/?#]+\/reports\/?(?:[?#]\|$)/i)`, the form the prompt gives, which fits that page only, with any query and in any case | `/reports` |
| `waitForURL("**/reports")` | `/reports` |
| `.not.toHaveURL(...)`, a check in a comment, a variable, an address off the base origin | nothing |
| `toHaveURL(/\/$/)`, a regex or a glob with a wildcard inside | nothing |

The rule that refuses writes reads the same addresses, so a spec that arrives on a
read-only page may not press what writes there.

## Ranking

Regressions are not equal, so the value order is explicit:

```
value = (1 + 2*entry + 2*writes + 3*money + 2*auth) * sqrt(1 + elements)
```

Entry points, forms that write, money paths (`checkout`, `billing`, `invoice`,
`subscription`, `order`, `refund`) and auth paths (`login`, `signup`, `password`,
`session`, `mfa`, `api-key`) carry the weight. The element count only breaks ties,
under a square root, so a busy settings page does not outrank checkout on volume.
Every weight that fired is printed beside the row, so a ranking can be argued with.

## Credentials

The owner's session is the owner's. It never enters a prompt, a log, a generated
spec or this repository.

- The operator logs in once by hand and saves a Playwright `storageState` file
  **outside the repo**.
- `explore.storage_state_env` names the environment variable holding that path.
  covergen reads the variable, hands the path to Playwright, and logs whether a
  session was present, never where it lives and never what is in it.
- Generated specs will reference a fixture that loads the same env-named path.
  No spec ever contains an email, a password, a token or a cookie.
- `explore.base_url_env` works the same way, so a private preview URL stays out of
  the config file too.

## Read-only by default

Exploring a live site with a live session can do damage, so the crawl keeps to
reading. It navigates, reads the rendered DOM and follows same-origin links. It
never fills, submits or follows a logout route, which is in `ignore_patterns` by
default, and it never clicks unless `max_clicks` is set. `max_pages` is a hard
ceiling with no unlimited setting.

The controls known to write are opt in per route. `explore.allow_mutations` lists the route patterns
whose mutating elements may be generated against, and the owner is expected to
point `base_url_env` at a deployment they have marked disposable before setting
it. On every other route the mutating elements are reported and excluded from the
targets, so a generation pass would exercise the page without pressing Delete.

A control counts as writing when it sits in a form, when its name reads
destructive, when only the accessibility tree lists it, or when the crawl clicked it
and the click guard (below) stopped something. The last counts on every page with a
control of that role and name, except one where a click on it landed and nothing was
sent. A page is also not targeted when the clicks that reach it sent something,
unless the page's route is in `allow_mutations`; allowing it allows those clicks. The
report says so for each control and each page. A page that sends requests of its own
while the crawl clicks looks the same, and is held back too. So a site that posts on
every click, as click analytics do, has every control the crawl clicked held back.

The rest covergen cannot tell. A generated spec runs in the target's own Playwright
with nothing guarding the network, so a harmless-looking control whose script sends a
POST does send it, on each of the gate's runs and on every run of the kept spec, when
the crawl did not see it: with `max_clicks` at 0, when the crawl did not get to that
control, or when the request leaves late. The crawl stops watching a click once no
request has started or ended for about half a second, so a write behind a longer
timer goes unseen and its page or control can still be targeted.

### Clicking, when you ask for it

A client-side router can open a page from a click and leave no link to follow.
With `explore.max_clicks` above 0 (or `--max-clicks <n>`), once the link crawl is
done, covergen clicks at most that many controls and adds the pages they open.

**What is clicked.** A visible, enabled `button`, `tab` or `menuitem` with a name
that no other control of its role on the page has, outside any form, whose name
does not read destructive. When a click opens no page but shows controls that
were not there before, such as an opened menu, those may be a second click. There
is never a third. Pages go in crawl order, and a control already tried on another
page waits until every new one has had its turn.

**What is blocked.** Each attempt opens the page in a fresh browser with the saved
session and closes it afterwards. The page loads as usual. Then, before the first
click and until that browser is gone:

- every request that is not GET or HEAD: fetches, beacons, pings, forms, deferred
  fetches, and whatever a page sends while it is being left. They are stopped by
  the browser's own request interceptor (Chrome DevTools Protocol, `Fetch`), not
  by a script in the page;
- every navigation off the base origin or to an `ignore_patterns` route, a
  redirect that leads there included;
- every new WebSocket, and every message on one that is already open;
- new workers, WebTransport and WebRTC connections. A page that opened one of
  these before the click is not clicked at all, because it can send without making
  a request, and the report counts it. Service workers do not run, and Chrome's
  own reporting (Reporting API, NEL) is off.

Downloads are not saved and `confirm` dialogs are dismissed. The report's blocked
count covers the requests, sockets and socket messages stopped by the time the
page was read. One still queued when the browser closes is dropped, not counted.
A click whose script never returns is given up on after a minute.

**What this cannot promise.** A site that changes data on a GET request can still
be changed: the guard goes by the method, and a GET a click sends goes out.
`ignore_patterns` applies to navigations only, so a click's `fetch("/logout")`, a
prefetch or prerender of it, or a download link to it still sends that GET. Loading
a page is not limited: not before the click, and not when a page a click found is
opened again by its address to read it. A page that writes when it loads writes
then. Point it at a deployment you can afford to change.

The report marks each page found this way `click-only`, says which click reached
it, and says when its address does not open by itself:

```
/exports: button "Menu", then menuitem "Exports" on /, cannot be opened directly
/reports: tab "Reports" on /
clicks: 5 tried, 2 pages found, 2 requests blocked, 0 controls skipped as mutating
```

### Tabs, menus and dialogs that keep the address

The same clicks also show what is behind a control that opens no page. No click is
made for this alone. When a click leaves the path alone and controls appear that
were on the page neither when it was read nor just before the click, each joins the
page's elements with the click, or the two clicks, that showed it:

```
/reminders: tab "Upcoming", tab "History", button "Show dates" behind tab "History"
```

- An element that is in the HTML but not visible gets its click the same way. If no
  click tried showed it, it is reported as `not visible` and is not a target. With
  `max_clicks` at 0 covergen does not check, and lists it as if it were on screen.
- A control with the role and name of one already on the page is not listed again,
  since a spec could not tell the two apart. The summary line counts them, and if
  either one writes, both count as writing.
- A name also counts as writing when a click puts another control in the place of the
  one that had it, and the new one writes, or its click handler or form is not the one
  that was there. Only a handler set as an attribute or as `onclick` can be read, so one
  swapped with `addEventListener` goes unseen.
- What writes is decided as anywhere else: a Delete button in a dialog is a target
  only on a route in `allow_mutations`. The same goes for anything shown by a click
  that sent something the crawl blocked, since a spec would have to make that click.
- These elements count in the ranking like any other, so the value of a page with
  panels can rise when `max_clicks` is set. A spec has to address them too before
  the page counts as covered.
- A page that itself needs a click keeps the two apart: the way to the page, then the
  click on it. The crawl never makes more than two clicks in a row from an address
  that opens, so on a page two clicks away it opens no panel.
- A control past the second click is never tried. If it writes only by its script, and
  its name does not say so, it can become a target, and the generated spec would write.

The prompt lists the elements on the page first, then each group under a line such as
`After clicking tab "History":`. When a spec fails and it names a target behind a click
it never makes, the repair message names that click.

`npx tsx scripts/click-routes-demo.ts` prints the click-only report for a small invented
app, with no model and no live site.

### Testing a page only a click reaches

The prompt for such a page says how to get there: the page to start on, the click
or clicks by role and name, then a pattern the address has to match, in any case and
with any query. When the address opens by
itself too, it says that first and gives the clicks as the other way in. It asks
for the main action on the page itself, after arriving. A spec that neither opens the
page nor checks that it arrived there is refused as `no_assertion`. One that only clicks
and checks the address is still accepted if it fails without the click, as for a
link; the PR body then shows that click as what it protects.

A page the server does not know fails every spec that opens it with `page.goto`.
When one fails, or passes and then fails, the repair message repeats the clicks,
and names the `goto` as the cause if the spec has one. In a path, `:id` stands for
one record: the prompt holds no real id, so the spec has to find one on the page.

A page whose clicks sent something the crawl blocked is not targeted unless its route
is in `allow_mutations`, since making the clicks in a spec would send it.

The journal and the PR body's flow map name the clicked controls. A name that holds
the site's host name, in any case, or something shaped like a credential, such as an
account button named by an email address, is left out of both. Nothing recognizes a
person's name or a phone number, so check the flow map before the PR goes public.

## Errors a page logs while it loads

The crawl has each page open anyway, so the report also lists what went wrong in
it, by route, with a count when something happened more than once:

```
errors while loading: 2 of 14 pages
  /reports: HTTP 500 on GET /api/reports (2 times)
  /reports: uncaught TypeError: rows is undefined
  /settings: console error: Failed to load resource: net::ERR_FAILED (https://widgets.example/w.js)
```

It covers uncaught exceptions and unhandled rejections, `console.error`, and every
response of 400 and up, the page's own included, so a link to a missing page shows
as its 404. Third-party scripts count too.

- **It only reports.** No rank, target, verdict or exit code depends on it, and
  nothing of it goes into a prompt, a spec, the journal or a PR body. Pages log
  errors they expect, and a gate on them would refuse good specs.
- **It covers loading, not clicking.** During a click the crawl blocks requests, and
  the errors that causes are not the site's. A page that only opens by clicks is not
  in the count. Errors after the page has settled go unseen.
- **The text is cleaned.** Only the first line is kept, at most 160 characters. URLs
  lose their query, and a message holding something shaped like a credential is left
  out. Nothing recognizes a person's name, so read the list before you share it.

At most five errors are printed for one page, and the rest are counted.

## Config

```yaml
repos:
  - name: web-app
    root: ./web-app
    runner: vitest
    sources: ["src/**/*.ts"]
    explore:
      base_url_env: COVERGEN_EXPLORE_BASE_URL       # the variable, not the URL
      storage_state_env: COVERGEN_EXPLORE_STORAGE_STATE
      allow_mutations: ["/settings/profile"]        # default [], read-only
      max_pages: 25
      max_clicks: 20                                # default 0, never clicks; at most 200
      ignore_patterns: ["/logout", "/admin/**"]
      spec_glob: "e2e/**/*.spec.ts"                 # the specs that already exist
      seed_routes: ["/reports", "/settings/team"]   # default [], routes no link reaches
      sitemap: true                                 # default false, also seed /sitemap.xml
      logged_in: { role: button, name: "Account menu" }  # optional, only a logged-in page shows it
      idiom_pack: ./idioms/playwright.md            # optional, the bundled playwright pack is the default
      max_specs: 3                                  # default 3, at most 20, flows one run generates for
```

`spec_glob` is the one key beyond the five the design started with: the coverage
half has to know where the existing specs live. `seed_routes`, `sitemap` and
`max_clicks` reach the routes no link does, and `logged_in` proves the session
worked before anything is ranked.

## The gate stays a gate

A candidate spec is accepted only when all of these hold, and each failure has a
name the report prints:

| Rejection | Meaning |
| --- | --- |
| `flaky` | Did not pass three times in a row against the live target. |
| `no_assertion` | Asserts nothing a regression could break: no visible state change, no network response, no URL change. For a page only a click reaches, also a spec that never opens it or checks its address. |
| `action_removable` | Still passed with its main action commented out. This is the end to end analogue of the mutation spot-check, and it is the one that catches a spec that only proves the page loaded. |
| `mutation_not_allowed` | Uses a mutating element on a route outside `allow_mutations`. |
| `credential_in_spec` | Contains something shaped like an email, password, cookie or token. Refused before it is ever written. |
| `off_site` | Navigates off the base origin. |
| `duplicate_flow` | The flow is already covered by an existing spec. |

`action_removable` is the load-bearing one and the reason this is worth building:
a generated end to end spec that navigates and asserts the title passes forever
and protects nothing.

`covergen explore` runs every generated spec through this gate
(`evaluateFlow` in `src/explore-gate.ts`). The shape check comes first, then five
static rules, `credential_in_spec`, `off_site`, `mutation_not_allowed`,
`duplicate_flow` and `no_assertion`, which refuse a spec before any file is
written, then `flaky`, then `action_removable`. Specs accepted earlier in the
same run count for `duplicate_flow`, so two flows cannot be credited with one
spec.

During the gate the spec is written as a new file under `spec_dir` (an existing
path is refused, never overwritten), run `k` times through `test_command` with
the spec path appended, and deleted afterwards whatever the verdict. Only once
the verdict is `accepted` does the run write it for good, again as a new file:
a path that appeared in the meantime is refused as `spec_exists`, never
overwritten. A first-run failure is `build_failed` or `test_failed`, a later one is
`flaky` with the run number. The child gets the base URL and the storage state
path under their configured variable names, and any output tail kept for the
report has both values replaced by `${NAME}`. Violation messages name the shape
found, never the matched text.

Both assertion rules read the spec as a list of statements
(`scanSteps` in `src/explore-steps.ts`), each an action (`click`, `dblclick`,
`fill`, `type`, `press`, `check`, `uncheck`, `selectOption`, `setInputFiles`,
`tap`, `dragTo`, or any `page.goto` after the first), an assertion (an `expect`,
or a `waitForResponse` whose response is asserted on), the first navigation, or
other. An assertion counts when it comes after the first action and a
regression could break it: `toHaveURL`, `toBeVisible`, `toBeHidden`,
`toHaveText`, `toContainText`, `toHaveValue`, `toHaveCount`, `toBeChecked`,
`toHaveAttribute`, or an `expect` on a response's status or JSON. A title,
`expect(true)`, `toBeDefined` on a locator, and anything asserted before the
first action only prove the page loaded. `no_assertion` refuses a spec with no
counting assertion.

The main action is the last action before the last counting assertion: the
step whose effect the spec's final real check is about. After the `k` passes
its whole statement, every line of a multi-line chain, is commented out with
`// covergen: removed for the action-removal check`, that variant is written
over the spec and run once. If it still passes, the spec is `action_removable`;
if it fails, the spec is kept and the result records the removed action's line
and verb for the PR body. A variant that does not build proves nothing either
way, so it is refused as `action_removable` too. The check is always on.

A refused spec is not thrown away: it goes through the unit pipeline's
`repairLoop` (`src/repair.ts`) with `exploreRepairMessage`, which tells the
model what the gate found in the same chat, and the same `max_repair_rounds`.
`flaky` gets one round, `no_assertion` and `action_removable` share one, and a
repaired spec passes every check again from the top.

The gate's config keys, under `explore:`:

| Key | Default | Meaning |
| --- | --- | --- |
| `test_command` | `["npx", "playwright", "test"]` | The target repo's own Playwright, run from `cwd` with one spec path appended. |
| `spec_dir` | the literal head of `spec_glob` | Where generated specs are written: `e2e/**/*.spec.ts` gives `e2e`. |
| `k` | `3`, minimum `2` | Passes in a row before a spec counts as stable. |
| `timeout_ms` | `120000` | Ceiling on one run of `test_command`. |
| `max_specs` | `3`, maximum `20` | Open flows one `explore` run generates specs for, best value first. `--limit` overrides it. |

## What the PR body shows

`covergen pr --from <journal>` builds it from an explore journal alone
(`exploreBody` in `src/journal.ts`): the flow map (every route crawled, its value,
why, the clicks that reached it when no link did, covered before the run and covered now), one row per spec written with its
route, its passes (`k` of `k`) and the action whose removal broke it, the flows
the gate refused with their verdict names, and one line naming the seven rules.
Nothing is regenerated or re-run to build it.

## The explorer today

```
covergen explore --repo <name> [--limit <n>]
```

Logs in with the storage state, checks the first page is a logged-in page, crawls
up to `max_pages` internal links and seeded routes read-only, clicks for more when
`max_clicks` is set, records routes and
interactive elements, matches them against the `page.goto` and
`getByRole` targets and address checks in the repo's existing specs, and prints the uncovered-flow
report. Then, for the open flows (not covered, with at least one target), best
value first and at most `--limit` (default `explore.max_specs`), it builds the
flow prompt, asks the configured generator backend for one spec, runs it through
the gate and the repair loop, and writes an accepted spec at
`<spec dir>/covergen/<route slug>.spec.ts`. It prints one verdict line per
targeted flow, the paths written, the journal path and the `covergen pr --from`
line that opens the draft PR. Explore never pushes, branches or opens a PR.

The journal at `<state dir>/runs/<id>.json` carries `kind: "explore"`, the flow
map capped at `max_pages` (with the clicks that reached a page, in words), each accepted spec with its route, value, reasons,
passes and removed action, and each rejected flow with its verdict. It is
rewritten after every gate decision and holds routes, never the base URL or
the session path. The run stops between flows at `sweep.max_tokens_per_run` and
`sweep.max_minutes`; SIGINT, SIGTERM, SIGHUP or SIGQUIT marks the journal aborted and
keeps the specs already written. Exit 0 with a spec written, 2 with none, 130 on a signal
and 1 when the session check fails. During the crawl, which is all `--dry-run` does,
there is no journal yet, SIGTERM and SIGHUP exit 1 and SIGQUIT exits 131.

```
covergen explore --repo <name> --dry-run
```

stops after the report: it generates nothing and writes nothing.

| File | Responsibility |
| --- | --- |
| `src/explore.ts` | Flow model, route normalization, scope and ignore matching, crawl, ranking, report |
| `src/explore-html.ts` | HTML to snapshot (title, links, role and accessible-name elements), the aria snapshot parser and merge, plus a static HTTP reader |
| `src/explore-browser.ts` | Chromium reader: storage state in, `page.content()` into the same parser, names corrected by one aria snapshot per page; the click attempt and its guard |
| `src/explore-errors.ts` | What goes wrong in a page while it loads, cleaned for the report |
| `src/explore-specs.ts` | Scan existing specs for `page.goto`, address checks and `getByRole` targets, index them |
| `src/explore-prompt.ts` | Prompt blocks for one flow: idiom pack, rules and format; a style spec and the flow map; the target and the clicks that reach it |
| `src/explore-rules.ts` | The seven rejections as ids with prompt-ready descriptions |
| `src/explore-generate.ts` | One flow prompt to a `FlowCandidate` through any backend's `continueChat`, the shape check, spec paths |
| `src/explore-gate.ts` | The end to end gate: static rules, pass^k, the action-removal check |
| `src/explore-run.ts` | The generating run: crawl, pick open flows, generate, gate, repair, write, journal |

### Previewing a flow prompt

```
covergen explore --repo <name> --dry-run --show-prompt
```

prints, after the report, the three prompt blocks for the top-ranked flow a
generation pass would target. No generator is constructed and nothing is sent.
The blocks name `base_url_env` and `storage_state_env`, never their values: a
generated spec loads its session with
`test.use({ storageState: process.env.<storage_state_env> })` and navigates with
relative paths. The idiom pack is `explore.idiom_pack`, else the bundled
`idioms/playwright.md`; the repo-level `idiom_pack` belongs to the unit runner and
is not read here. A generated spec would go to
`<spec dir>/covergen/<route slug>.spec.ts`, where the spec dir is the literal
head of `spec_glob`.

`playwright-core` is a dependency; browsers are not bundled. The reader finds one
through `PLAYWRIGHT_BROWSERS_PATH`, or `COVERGEN_BROWSER_PATH` names the
executable. Because both readers feed one parser, the crawl, the matching, the
ranking and the report are unit tested against a fixture site over a temp HTTP
server with no browser at all, which is what keeps CI green.

## Try it

```bash
npm run demo:explore
```

The demo needs no key, no model and no live site. It copies
`fixtures/explore-app` (a small notes app behind a cookie login) to a temp
directory, starts it on a loopback port, writes a storage state with its
synthetic session cookie outside the copy, and runs the real explore loop with
the fixture's own `npx playwright test`. The generator is a replay of canned
replies in `fixtures/explore-app/replies/`, so the run is the same every time.
It needs a Chromium the pinned Playwright can launch: `npx playwright install
chromium`, or `COVERGEN_BROWSER_PATH` naming one. The expected output:

```
explore: / action_removable (line 5)  [gate, round by round: action_removable, action_removable]
explore: /notes/new accepted, wrote e2e/covergen/notes-new.spec.ts  [gate, round by round: accepted]
explore: /settings/profile credential_in_spec (line 5)  [gate, round by round: credential_in_spec, ...]
explore: /notes/:id mutation_not_allowed (line 5)  [gate, round by round: mutation_not_allowed, ...]
explore: /reminders accepted, wrote e2e/covergen/reminders.spec.ts  [gate, round by round: test_failed, accepted]
explore: /settings accepted, wrote e2e/covergen/settings.spec.ts  [gate, round by round: no_assertion, accepted]
explore: /activity accepted, wrote e2e/covergen/activity.spec.ts  [gate, round by round: test_failed, accepted]
explore: /archive off_site (line 5)  [gate, round by round: off_site, ...]
```

before them the flow map (`/notes` covered by the fixture's one existing spec,
`/archive` and `/reminders` reached only through the sitemap, `/activity` only through the Account
menu) with the clicks that found it:

```
/activity: button "Account", then menuitem "Activity" on /, cannot be opened directly
clicks: 5 tried, 1 page found, 0 requests blocked, 3 controls skipped as mutating
```

and after them the PR body
preview with each accepted spec's 3 of 3 passes and the action whose removal
broke it. `/settings` shows the repair loop: a title-only spec refused as
`no_assertion`, then a repaired one accepted. `/activity` shows it for a page only a
click reaches: the server answers 404 for its address, so the first spec, which
opens it, fails, and the second starts on `/` and clicks. `/reminders` shows it for a
button only a tab shows: the first spec looks for the button without opening the tab
and fails, and the second clicks the tab first. The script exits 1 when any
expected verdict is missing, and `src/explore-demo.test.ts` asserts the same
under `npm test`. Nothing is written into the checkout.

## Known limits

- **Names come from two places.** The parser follows the accessible-name order
  (`aria-labelledby`, `aria-label`, an associated `<label>`, own text including an
  image's `alt`, then `title`, `placeholder`, `value`), which is what a static page
  can say. The browser reader then takes one aria snapshot per page and lets the
  accessibility tree's name win where the two disagree; elements only the tree
  lists (shadow DOM, custom elements) are added and treated as writes unless they
  are plain links. Still approximate: the parser pairs elements with the tree by
  role and order, so a page whose DOM order differs from its tree order, or that
  hides one control before another of its role, can pair the wrong two. With
  `max_clicks` set the elements are paired by name first, but which controls to click
  is still decided on the pairing by order, so a control after a hidden one that
  writes may go untried. And CSS-generated text and `aria-hidden` subtrees are only right
  through the browser reader.
- **Client-side routing produces no links.** A router that pushes state from a
  click leaves nothing in the DOM to follow. `seed_routes` and `sitemap: true`
  queue those routes right after the base URL, still under `max_pages`, the scope
  check and the ignore patterns, and the report marks such a flow `seeded`.
  `max_clicks` finds the ones a click or two opens. Still invisible: a route behind
  a third click, behind a form, or behind a control the accessibility tree lists
  and the HTML does not (shadow DOM), which is treated as a write.
- **`mutating` is conservative.** A logout link in the nav marks every page as
  containing a write. That only excludes the element from the targets, but it does
  inflate the ranking.
- **Session expiry is caught on the first page.** With `logged_in` set, a first
  page without that element stops the crawl with `explore: session check failed`
  and exit 1. Without it, a storage state whose first page lands on a login-shaped
  route (other than the base URL itself) stops the same way. The report header
  says which check ran: `session: checked`, `heuristic` or `none`. The heuristic
  misses an app that shows its login form on the base URL without redirecting;
  set `logged_in` for that.
- **A crawl is not free and not invisible.** It hits a real server, with real
  analytics, rate limits and audit logs, as the owner.

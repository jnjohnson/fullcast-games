# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev        # Vite dev server with HMR (runs the Worker via @cloudflare/vite-plugin)
npm run build      # Production build
npm run preview    # Build + wrangler dev
npm run deploy     # Build + deploy to Cloudflare Workers
npm test           # Vitest (runs inside the Workers runtime via @cloudflare/vitest-pool-workers)
```

## Architecture

Full-stack app on **Cloudflare Workers** with a **Vue 3 SPA** frontend. All player data comes live from the **College Football Data (CFBD) GraphQL API**. There is no database. **Cloudflare KV** (`CFBD_CACHE` binding) is used for short-lived caching.

### Server (`server/`)

- **`index.js`**: Worker entry point. Routes by pathname:
  - `GET  /api/transfer-wizard/get-players?difficulty=` → `getPlayers`
  - `POST /api/transfer-wizard/submit` → `checkAnswer`
  - `GET  /api/guys/search?q=<text>` or `GET  /api/guys/search[?position=&school=&conference=&year=]` → `searchPlayers` (text or dropdowns, never both)
  - `GET  /api/guys/player?playerId=` → `getPlayerById`
  - `GET  /api/guys/player-stats` → `getPlayerStats`
  - `GET  /api/guys/videos?firstName=&lastName=&position=` → `getPlayerHighlights`
  - `GET  /api/more-or-less/question[?from=<id>][&type=player|coach|school]` → `getQuestion`
  - `POST /api/more-or-less/answer` → `submitAnswer`
  - `GET  /api/ladder/question[?from=<id>]` → `ladder.getQuestion`
  - `POST /api/ladder/answer` → `ladder.submitAnswer`
  - `POST /api/ladder/lifeline` → `ladder.useLifeline`
  - `GET  /api/ladder/search?kind=team|coach|qb&q=` → `ladder.search`
  - Anything else → 404
- **`cfbd.js`**: `cfbdGql(query, variables, env)` POSTs to `https://graphql.collegefootballdata.com/v1/graphql`. It returns `data` and throws on HTTP or GraphQL errors. The schema is Hasura-style (`where` with `_eq` / `_in`, `orderBy`, `*Aggregate`).
- **`kv.js`**: `kvGet` / `kvPut` JSON helpers for `CFBD_CACHE`. `kvPut(key, value, env, ttl)` takes an optional TTL in seconds (default 1 hour).
- **`constants.js`**: `P4_SCHOOLS`, shared by Transfer Wizard and More or Less.
- **`utils.js`**: `randomItem` and `shuffle`, shared by More or Less and The Ladder.
- **`transferWizard.js`**: Transfer Wizard game logic (see Game Flow).
- **`moreOrLess.js`**: More or Less game logic (see Game Flow). Exports pure helpers `winPct`, `sumStatRows`, `isCorrect` and `formatValue` for unit tests.
- **`ladder.js`**: The Ladder game logic (see Game Flow). Exports pure helpers `offseasonYear`, `subjectKey`, `predictStartingQB`, `toGameEntry`, `findAnswer`, `chooseQuestion`, `latestPoll` and `searchIndex` for unit tests.
- **`guys.js`**: Guys page logic:
  - `searchPlayers(request, env)` finds a random player from either a free-text query (AI search) or the Advanced dropdowns (no AI), never both (see Game Flow (Guys search)). Returns `{ player, stats, interpretation }`.
  - `getPlayerById` returns `{ player, stats }`, the same shape as `searchPlayers` minus `interpretation`.
  - `getPlayerStats(playerId, env)` takes a **numeric ID**, not a Request. It returns the stat map directly: `{ [category]: { statNames: [], seasons: [{ season, team, stats: {} }] } }`. It sums per-game `gamePlayerStat` rows into season totals and computes AVG, FG %, and XP %.
  - `getPlayerHighlights` wraps `youtube.js`.
- **`guysFilters.js`**: Pure helpers for the Guys search, with no I/O: allowlists (`POSITION_GROUPS`, `CONFERENCES`, `PROMINENCE`), `STARTER_BARS`, `sanitizeFilter`, `filterFromParams`, `ADVANCED_FILTER_PARAMS`, `resolveScope`, `buildCandidates`, `meetsProminence`, `matchesPositions` and `describeFilter`.
- **`guysParser.js`**: `parseGuysQuery(query, env)` makes one Claude (`claude-haiku-5-5`) call with structured outputs (`FILTER_SCHEMA`) and returns `{ filter }` or `{ refused: true }`. Its output is untrusted and always goes through `sanitizeFilter`.
- **`youtube.js`**: `getPlayerVideos()` searches YouTube Data API v3 for 4 highlight videos. Results are cached in KV under `yt:First_Last_POS` for 24h.

### Frontend (`src/`)

- **`router/index.js`**: `/` (HomeView), `/transfer-wizard`, `/guys`, `/more-or-less`, `/the-ladder` (all but home lazy-loaded).
- **`views/TransferWizard.vue`**: Shows a transfer route and 4 player buttons, then POSTs the answer and animates correct (green) or incorrect (red).
- **`views/MoreOrLess.vue`**: Two subject cards (A's value shown, B's hidden), More/Less buttons, and a streak counter. On a correct guess it prefetches the next question while the reveal is shown. The best streak is stored in `localStorage` under `mol-best-streak`.
- **`views/Ladder.vue`**: The Ladder. It shows the subject card and the question prompt, plus a guess box built on `components/AutocompleteInput.vue`. It also has five miss markers and a one-time **Lifeline** button that swaps the guess box for 4 choice buttons. Solved questions stay on screen as rungs, each with its answer in green (`history`). A rung that continues the chain is joined to the one above by a connector line, and only rungs that start a chain show the subject card. A correct guess loads the next question below the last rung, with no Next button, then calls the autocomplete's `focus()` to scroll the new text box to the center of the screen. The best score is stored in `localStorage` under `ladder-best-score`.
- **`components/AutocompleteInput.vue`**: A dependency-free combobox. It debounces requests to `/api/ladder/search` and supports keyboard navigation (↑/↓/Enter/Esc) and closing on an outside click. It emits `select` with `{ id, name, detail }`, or with `null` when the text is edited after a pick, and exposes `clear()` and `focus()`. `focus()` scrolls the input to the center of the screen and focuses it.
- **`views/Guys.vue`**: "Remember A Guy" random player lookup.
  - The main input is a text box (`query`, max 200 characters). Submitting the form calls `searchPlayers()`, which sends either `q` or the dropdown selections to `/api/guys/search`. The two are either/or: the box is hidden while the advanced filters are shown (`showAdvanced`), and `toggleAdvanced()` clears both the box and the dropdowns on every switch. The server's `interpretation` is shown as "Searching for: ..." under the box.
  - The dropdowns sit in a collapsible "advanced filters" section (`showAdvanced`). Filters are driven by the `FILTER_DEFS` array (`position`, `school`, `conference`, `year`), which renders one custom checkbox dropdown per filter in a `v-for` loop. Option lists (`POSITIONS`, `SCHOOLS`, `CONFERENCES`, `YEARS`) are hardcoded constants and must match the server's allowlists in `guysFilters.js`. `SCHOOLS` names must match CFBD `school` values.
  - Each dropdown trigger shows the current selections, comma-separated. `formatYearChips` collapses consecutive years into ranges (e.g. `2012 - 2018`).
  - School and conference are mutually exclusive: selecting one disables the other (`isFilterDisabled`).
  - `toggleFilter` opens one dropdown and closes the rest. A document click listener (`onDocClick` with `groupRefs`) closes dropdowns when the user clicks outside them.
  - The Reset button calls `reset()`, which clears the text box, filters, player, stats, videos, and the URL query params.
  - Loading a player writes `?playerId=` to the URL, so a player can be shared by link. On mount, the page restores the query and loads that player if the params are present.
  - The player card has a share button (`sharePlayer`) that shares the current URL. It opens the native share sheet when `navigator.share` exists. Otherwise it copies the link to the clipboard and shows a check icon for 2 seconds (`linkCopied`).
  - The page shows a stats table per category and embedded YouTube highlight iframes.
- **`assets/base.scss`**: Global SCSS variables (dark theme, cyan `$ptku-blue` `#50EFEC` primary, magenta `$ptku-pink` `#D12CDC` secondary).
- **`assets/main.scss`**: Global button styles. `.button-alternate` is the magenta secondary button.

## Game Flow (Guys search)

The user describes the kind of player to remember ("Prominent Michigan players from the Rich Rod era"). Claude turns the text into filters. The server then picks a random matching player from CFBD. The model never sees CFBD data, and its words never reach the page.

1. **Parse**: `q` is trimmed, stripped of `<>` and control characters, and capped at `MAX_QUERY_LENGTH` (200). `parseGuysQuery` returns `{ understood, schools, conferences, coaches, positions, seasonStart, seasonEnd, prominence }`. The raw result is cached in KV under `guys:parse:v<PARSE_CACHE_VERSION>:<sha256 of lowercased q>` for 30 days, including "not understood" results. Bump `PARSE_CACHE_VERSION` after changing the prompt or schema. Model calls (cache misses only) are rate limited per IP by the `GUYS_PARSE_LIMITER` binding (10 per minute, in `wrangler.jsonc`). Errors: 400 too long, 422 not understood or refused, 429 rate limited, 503 API error.
2. **Validate**: `sanitizeFilter` drops anything not on an allowlist, caps list lengths, and turns the season range into `years` (clamped to `FIRST_STATS_SEASON` (2004), when CFBD's per-game stats begin, through `latestStatsSeason()`). A search with no text uses `filterFromParams` instead, which builds the filter from the dropdown params with the same allowlists (and larger list caps). Dropdown searches never call the model, and their prominence is always `any`. A request with both `q` and dropdown params gets a 400.
3. **Scope**: `resolveScope` turns the filter into a list of team-seasons. It uses the team directory (CFBD `historicalTeam`, FBS + FCS since 2004, one row per stretch of conference membership, cached as `guys:teams`) and coach tenures (`coach` matched by last name, then first name, cached as `guys:coach:<name>`). Coaches limit the scope to their seasons. Schools and conferences narrow it, using conference membership in each season, with Pac-10/Pac-12 and Big East/American Athletic treated as the same conference. With no school, conference or coach, only FBS teams are searched. School names match loosely (`normalizeName` plus `SCHOOL_ALIASES`).
4. **Pick**: `pickCandidate` shuffles the team-seasons and loads candidates for up to 12 of them, 4 at a time, until one has a player matching `positions` and `prominence`. A team-season's candidates come from one CFBD request: `VOLUME_STATS` rows (pass attempts, carries, receptions, tackles, FG attempts, punts) plus the school's draft picks in the following 5 years. They're cached as `guys:ts:<teamId>:<season>`: 1 day for the latest season, 30 days for the 5 before it, 180 days otherwise.
5. **Prominence**: `any` = had volume stats that season. `starter` = met a `STARTER_BARS` mark that season, or was drafted. `star` = drafted. CFBD has no stats for offensive linemen, so OL and LS players are only found through the draft (`NO_STAT_POSITIONS`, drafted within 4 years of the season).
6. The response is `{ player, stats, interpretation }`. `interpretation` is built by `describeFilter` from the validated filter and CFBD coach names only. A 404 includes `interpretation` so the page can show what was searched.

## Game Flow (Transfer Wizard)

1. `get-players` asks CFBD `transfer` for up to 50 transfers matching the difficulty, then picks 4 at random:
   - `easy`: 2026 QBs to a random set of P4 schools
   - `medium`: 2026 QB/RB/WR
   - `hard`: QB/RB/WR, any season
   - `sickos`: no filter (the default)
2. For each candidate, it fetches that player's full transfer history. `buildTransferChain` turns it into a list of stops and handles several edge cases: duplicate destinations, null destinations, and gaps where `fromTeam` doesn't match the previous `toTeam`. The first candidate whose chain is playable becomes the question.
3. The correct player is cached in KV, keyed by `JSON.stringify(question)`. The response is `{ question, players: [{ name, id }] }`, where each `id` is `First_Last_POS`.
4. `submit` POSTs `{ question }`. The server looks up the cached answer and returns `{ pid: [id] }`, or 404 if the cache entry has expired.

## Game Flow (More or Less)

The player guesses whether subject B had more or less of a stat than subject A. It's a streak game: each question's B becomes the next question's A, and the run ends on a wrong guess. Ties count as correct.

1. **Question types** (a fresh run picks one at random, with players weighted 2:1:1):
   - `coach`: win % from FBS `coachSeason` rows since 2000. The pool is coaches with at least 5 such seasons (`coachAggregate` count, then a random offset). The count is cached in KV under `mol:coach-count` for about 6 months.
   - `school`: win % for a `P4_SCHOOLS` school, summed from `coachSeasonAggregate` since 2000.
   - `player`: career totals for NFL draft picks from 2021 on (`draftPicks` → `collegeAthleteRecord`). Players are grouped as `qb`, `rb` or `wr` (WR + TE), and each group has its own stat list (`PLAYER_GROUPS` / `STATS`). The draft pool is cached in KV under `mol:draft:<group>` for 30 days. Totals come from one `gamePlayerStat` query filtered by category and type; `C/ATT` rows count completions. Players with a total of 0 are re-rolled.
2. `question` caches the full question, including B's value, under `mol:q:<uuid>`. The response leaves out B's value: `{ id, type, stat: { key, label }, a: { name, detail, value, display }, b: { name, detail } }`.
3. `question?from=<id>` continues the streak: the cached B becomes A, and a new B of the same type is picked (excluding the previous two subjects). Player chains switch to another stat for the group when A has a non-zero total for it. Returns 404 if `from` has expired.
4. `answer` POSTs `{ id, guess: 'more' | 'less' }` and returns `{ correct, b: { value, display } }`. Returns 400 for an invalid guess and 404 for an expired id.

## Game Flow (The Ladder)

The player names the last team, coach or QB that beat the subject (`beatBy`), or that the subject beat (`beat`). A correct answer becomes the next subject. A wrong guess counts as a miss and the player retries the same question. The run ends after `MAX_MISSES` (5) misses. Guesses are submitted by id, so the player has to pick an autocomplete suggestion. The game is meant for the offseason (February to early September).

1. **Start**: a random team from the latest AP poll (the final postseason poll if there is one), cached as `ladder:ranked:<year>`. The subject is that team, its coach, or its predicted starting QB, all taken from the team's most recent game.
2. **`subjectGames`** loads the subject's last `GAME_LIMIT` completed games (all divisions) and turns each into an entry with `self` and `opponent` sides of `{ team, coach, qb }`, newest first.
   - The QB is `predictStartingQB`: the player with the most pass attempts, since CFBD has no depth charts. It only counts if he's listed at QB.
   - The coach is only set when the team-season has exactly one `coachSeason` row.
   - The team is only set for FBS or FCS schools.
   - For a coach subject, the list stops at the first game where the coach can't be confirmed. For a QB subject, it keeps only the games he started.
   - Cached as `ladder:games:<kind>:<id>:<year>`.
3. **`chooseQuestion`** tries the 6 direction × answer kind pairings in random order. It uses only the single most recent loss or win: it never falls back to an older game. It skips answers already used this run (`run.usedKeys`, e.g. `coach:70`). It also skips games already used this run (`run.usedGameIds`), because one game can answer several questions in a row and bounce the chain between two teams (Freeman's last win → Pritchard's last loss → Notre Dame's last win). If no pairing works, the chain restarts from a ranked team and the response sets `restarted: true`.
4. The full question, including the answer and the run state (`{ score, misses, lifelineUsed, usedKeys, usedGameIds }`), is cached under `ladder:q:<uuid>` for 6 hours. `question?from=<id>` requires that question to be solved.
5. **`answer`** reveals the answer and game only on a correct guess or game over. **`lifeline`** (once per run) returns 4 choices. The distractors are the subject's other opponents in the same direction, topped up from the index.
6. **Autocomplete**: `getIndex(kind)` builds `[{ id, name, detail }]` lists of FBS/FCS teams, all coaches, and all athletes listed at QB (fetched in pages of 1000). They're cached as `ladder:index:<kind>:<year>` and also kept in memory in the isolate. `searchIndex` ranks prefix matches, then word-prefix matches, then substring matches.

**Caching**: rankings, games and indexes use `OFFSEASON_TTL` (~8 months). Their keys include `offseasonYear()`, which returns the previous year in January and the current year otherwise, so one offseason's data never carries into the next.

## Testing

Tests live in `test/` and run in the Workers runtime. The convention is:
- Mock `../server/cfbd.js` with `vi.mock` and stub `cfbdGql` responses in the order the function under test calls it. For example, `getRandomPlayer` makes three calls: count, then athlete, then gamePlayerStat.
- Import the handlers directly.
- For routing tests, call `worker.fetch(new Request(...), env)` using the default export of `server/index.js`. Don't fetch a live server.

## Environment Variables

Set these in `.dev.vars` for local dev and as Cloudflare secrets in production:
- `CFBD_TOKEN`: the `Authorization` header value for the CFBD API (e.g. `Bearer ...`).
- `YOUTUBE_API_KEY`: the YouTube Data API v3 key.
- `ANTHROPIC_API_KEY`: the Claude API key used by the Guys search parser. The Worker runs with the `nodejs_compat` flag because the Anthropic SDK imports Node built-ins.
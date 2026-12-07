import { cfbdGql } from './cfbd.js';
import { kvGet, kvPut } from './kv.js';
import { randomItem, shuffle } from './utils.js';
import { getPlayerVideos } from './youtube.js';
import { parseGuysQuery } from './guysParser.js';
import {
    FIRST_STATS_SEASON, VOLUME_STATS, ADVANCED_FILTER_PARAMS, latestStatsSeason, normalizeName, sanitizeFilter, filterFromParams,
    resolveScope, buildCandidates, meetsProminence, matchesPositions, describeFilter,
} from './guysFilters.js';

// GraphQL fragment for athlete fields shared across queries.
// Maps AthleteTeam entries to seasons using startYear as the season year.
const ATHLETE_FIELDS = `
    id
    firstName
    lastName
    jersey
    position { abbreviation }
    athleteTeams(orderBy: { startYear: ASC }) {
        startYear
        team { school }
    }
`;

// ─── Search ──────────────────────────────────────────────────────────────────

export const MAX_QUERY_LENGTH = 200;

// Bump to throw away every cached parse, e.g. after changing the parser prompt or schema.
const PARSE_CACHE_VERSION = 1;
const DAY = 24 * 60 * 60;
const PARSE_TTL = 30 * DAY;
const TEAM_DIRECTORY_TTL = 30 * DAY;
const COACH_TTL = 30 * DAY;

// Team-seasons are searched in parallel batches of this size, up to MAX_TEAM_SEASON_TRIES in total.
const TEAM_SEASON_BATCH = 4;
const MAX_TEAM_SEASON_TRIES = 12;

// A draft pick counts for a team-season if it came within this many years after the season.
const DRAFT_LOOKAHEAD = 5;

// CFBD caps list queries at 1000 rows, so long lists are fetched in pages.
const PAGE_SIZE = 1000;

const NOT_UNDERSTOOD = 'Couldn\'t turn that into a search. Try something like "Prominent Michigan players from the Rich Rod era".';

// GET /api/guys/search?q=<text>  or  GET /api/guys/search[?position=&school=&conference=&year=]
// Finds one random player, either from a free-text description (AI search) or from the Advanced
// dropdowns (no AI), never both. The text goes to Claude (cached in KV by text), which returns
// filters. Either way the filter is validated, turned into a list of team-seasons, and a random
// team-season is searched for a matching player. No text and no dropdowns gets any FBS player.
// Response: { player, stats, interpretation }, same player/stats shape as getPlayerById.
// Errors: 400 query too long or text sent with dropdowns, 422 query not understood, 429 rate limited,
// 503 parser unavailable, 404 nothing matched (with `interpretation` so the page can show what was searched).
export async function searchPlayers(request, env) {
    const params = new URL(request.url).searchParams;
    const query = normalizeQuery(params.get('q') ?? '');
    if (query.length > MAX_QUERY_LENGTH) {
        return Response.json({ error: `Prompt length must be under ${MAX_QUERY_LENGTH} characters.` }, { status: 400 });
    }
    if (query && ADVANCED_FILTER_PARAMS.some(key => params.has(key))) {
        return Response.json({ error: 'Use either the search box or the advanced filters, not both.' }, { status: 400 });
    }

    const latestSeason = latestStatsSeason();
    let filter;
    if (query) {
        const parsed = await getParsedQuery(query, request, env);
        if (parsed.error) return Response.json({ error: parsed.error }, { status: parsed.status });
        filter = sanitizeFilter(parsed.filter, latestSeason);
    } else {
        filter = filterFromParams(params, latestSeason);
    }

    const [teams, coaches] = await Promise.all([
        getTeamDirectory(env),
        filter.coaches.length ? getCoachSeasons(filter.coaches, env) : { seasons: [], names: [], unmatched: [] },
    ]);
    const interpretation = describeFilter(filter, coaches.names);
    const notFound = error => Response.json({ error, interpretation }, { status: 404 });

    if (coaches.unmatched.length && !coaches.names.length) {
        return notFound(`Couldn't find a coach named ${coaches.unmatched.join(' or ')}.`);
    }
    const scope = resolveScope(filter, teams, coaches.seasons, latestSeason);
    if (!scope.teamSeasons.length) {
        if (scope.unmatchedSchools.length) {
            return notFound(`Couldn't find ${scope.unmatchedSchools.join(' or ')}.`);
        }
        return notFound(`No seasons to search. Stats start in ${FIRST_STATS_SEASON}.`);
    }

    const candidate = await pickCandidate(scope.teamSeasons, filter, latestSeason, env);
    const loaded = candidate && await loadPlayer(candidate.id, env);
    if (!loaded) return notFound('No guys match that search. Try something broader.');

    return Response.json({ ...loaded, interpretation });
}

// Collapses whitespace and removes characters that could break out of the prompt's <query> tags.
export function normalizeQuery(text) {
    return text.replace(/[<>\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
}

// Returns the hex SHA-256 of `text`.
async function sha256(text) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// Returns { filter } (the model's raw filter) for `query`, or { error, status }.
// Parses are cached in KV by the lowercased query, including ones the model didn't understand,
// so repeating a query never calls the model twice. Calls to the model are rate limited per IP
// with the GUYS_PARSE_LIMITER binding when it is configured.
async function getParsedQuery(query, request, env) {
    const cacheKey = `guys:parse:v${PARSE_CACHE_VERSION}:${await sha256(query.toLowerCase())}`;
    let filter = await kvGet(cacheKey, env);

    if (!filter) {
        if (env.GUYS_PARSE_LIMITER) {
            const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
            const { success } = await env.GUYS_PARSE_LIMITER.limit({ key: ip });
            if (!success) return { error: 'Slow down! Try again in a minute.', status: 429 };
        }

        let result;
        try {
            result = await parseGuysQuery(query, env);
        } catch (e) {
            console.error('Guys query parse failed', e);
            return { error: 'Search is unavailable right now. Try again later.', status: 503 };
        }
        filter = result.refused || !result.filter || typeof result.filter !== 'object'
            ? { understood: false }
            : result.filter;
        await kvPut(cacheKey, filter, env, PARSE_TTL);
    }

    if (!filter.understood) return { error: NOT_UNDERSTOOD, status: 422 };
    return { filter };
}

// Fetches every page of a CFBD list query. `query` must take `$offset: Int!` and use `limit: PAGE_SIZE`
// on the list field `field`. Returns the concatenated rows.
async function fetchAllPages(query, variables, field, env) {
    const rows = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
        const page = (await cfbdGql(query, { ...variables, offset }, env))[field];
        rows.push(...page);
        if (page.length < PAGE_SIZE) return rows;
    }
}

// Returns the FBS and FCS team directory since FIRST_STATS_SEASON from CFBD `historicalTeam`:
// [{ teamId, school, conference, classification, startYear, endYear }], one row per stretch of
// conference membership (endYear is null for the current one). Cached in KV under `guys:teams`.
async function getTeamDirectory(env) {
    const cacheKey = 'guys:teams';
    const cached = await kvGet(cacheKey, env);
    if (cached) return cached;

    const rows = await fetchAllPages(`
        query($where: historicalTeamBoolExp, $offset: Int!) {
            historicalTeam(where: $where, orderBy: { id: ASC }, limit: ${PAGE_SIZE}, offset: $offset) {
                id school conference classification startYear endYear
            }
        }
    `, { where: {
        classification: { _in: ['fbs', 'fcs'] },
        _or: [{ endYear: { _isNull: true } }, { endYear: { _gte: FIRST_STATS_SEASON } }],
    } }, 'historicalTeam', env);

    const teams = rows.map(({ id, ...rest }) => ({ teamId: id, ...rest }));
    await kvPut(cacheKey, teams, env, TEAM_DIRECTORY_TTL);
    return teams;
}

// Looks up one coach by full name and returns his seasons since FIRST_STATS_SEASON, or null if CFBD has
// no such coach. Matches on last name; when several coaches share it, keeps those whose first name
// also matches (or all of them, if none do). Cached in KV under `guys:coach:<name>`.
// Returns { names: string[], seasons: [{ teamId, school, season }] } | null.
async function getCoach(fullName, env) {
    const key = normalizeName(fullName);
    const cacheKey = `guys:coach:${key}`;
    const cached = await kvGet(cacheKey, env);
    if (cached) return cached.names.length ? cached : null;

    const words = fullName.replace(/[^\p{L}\s'-]/gu, ' ').split(/\s+/).filter(Boolean)
        .filter(w => !/^(jr|sr|ii|iii|iv)$/i.test(w));
    const lastName = words.at(-1);
    let result = { names: [], seasons: [] };

    if (lastName) {
        const data = await cfbdGql(`
            query($lastName: String!, $since: smallint!) {
                coach(where: { lastName: { _ilike: $lastName } }) {
                    firstName lastName
                    seasons(where: { year: { _gte: $since } }) { year team { teamId school } }
                }
            }
        `, { lastName, since: FIRST_STATS_SEASON }, env);

        let matches = data.coach.filter(c => c.seasons.length);
        const firstName = normalizeName(words.slice(0, -1).join(''));
        if (matches.length > 1 && firstName) {
            const byFirst = matches.filter(c => normalizeName(c.firstName) === firstName);
            if (byFirst.length) matches = byFirst;
        }
        result = {
            names: matches.map(c => `${c.firstName} ${c.lastName}`),
            seasons: matches.flatMap(c => c.seasons.map(s => ({ teamId: s.team.teamId, school: s.team.school, season: s.year }))),
        };
    }

    await kvPut(cacheKey, result, env, COACH_TTL);
    return result.names.length ? result : null;
}

// Looks up each coach name. Returns { names, seasons, unmatched }: the CFBD names and combined seasons
// of the coaches found, and the requested names that matched nobody.
async function getCoachSeasons(coachNames, env) {
    const results = await Promise.all(coachNames.map(name => getCoach(name, env)));
    return {
        names: results.flatMap(r => r?.names ?? []),
        seasons: results.flatMap(r => r?.seasons ?? []),
        unmatched: coachNames.filter((_, i) => !results[i]),
    };
}

// Returns the candidate players for one team-season (see buildCandidates), from one CFBD request for its
// volume stats and the school's draft picks in the following years. Cached in KV under
// `guys:ts:<teamId>:<season>`: 1 day for the latest season, 30 days for recent ones (players are still
// being drafted), 180 days otherwise.
async function getTeamSeasonCandidates({ teamId, school, season }, latestSeason, env) {
    const cacheKey = `guys:ts:${teamId}:${season}`;
    const cached = await kvGet(cacheKey, env);
    if (cached) return cached;

    const stats = {
        gameTeam: { teamId: { _eq: teamId }, game: { season: { _eq: season } } },
        _or: VOLUME_STATS.map(s => ({
            playerStatCategory: { name: { _eq: s.category } },
            playerStatType: { name: { _eq: s.type } },
        })),
    };
    const draft = {
        collegeTeam: { school: { _eq: school } },
        year: { _gt: season, _lte: season + DRAFT_LOOKAHEAD },
    };
    const STAT_FIELDS = 'athleteId stat playerStatCategory { name } playerStatType { name } athlete { position { abbreviation } }';

    const first = await cfbdGql(`
        query($stats: GamePlayerStatBoolExp, $draft: DraftPicksBoolExp) {
            gamePlayerStat(where: $stats, orderBy: { id: ASC }, limit: ${PAGE_SIZE}) { ${STAT_FIELDS} }
            draftPicks(where: $draft) { year collegeAthleteRecord { id position { abbreviation } } }
        }
    `, { stats, draft }, env);

    let statRows = first.gamePlayerStat;
    if (statRows.length === PAGE_SIZE) {
        const rest = await fetchAllPages(`
            query($stats: GamePlayerStatBoolExp, $offset: Int!) {
                gamePlayerStat(where: $stats, orderBy: { id: ASC }, limit: ${PAGE_SIZE}, offset: $offset) { ${STAT_FIELDS} }
            }
        `, { stats }, 'gamePlayerStat', env);
        statRows = rest;
    }

    const candidates = buildCandidates(statRows, first.draftPicks, season);
    const ttl = season >= latestSeason ? DAY : season >= latestSeason - DRAFT_LOOKAHEAD ? 30 * DAY : 180 * DAY;
    await kvPut(cacheKey, candidates, env, ttl);
    return candidates;
}

// QUESTIONS
// Does candidate picker need to be shuffled AND THEN batched?
// Does getTeamSeasonCandidates method of caching mean a player could be cached multiple times under different queries?

// Picks a random player who matches `filter` from a random team-season in `teamSeasons`.
// Team-seasons are tried in shuffled batches of TEAM_SEASON_BATCH, up to MAX_TEAM_SEASON_TRIES, so a
// strict filter over a wide scope still finishes quickly. Returns a candidate ({ id, ... }) or null.
async function pickCandidate(teamSeasons, filter, latestSeason, env) {
    const order = shuffle(teamSeasons).slice(0, MAX_TEAM_SEASON_TRIES);
    for (let i = 0; i < order.length; i += TEAM_SEASON_BATCH) {
        const batch = order.slice(i, i + TEAM_SEASON_BATCH);
        const lists = await Promise.all(batch.map(ts => getTeamSeasonCandidates(ts, latestSeason, env)));
        const eligible = lists.flat().filter(c => matchesPositions(c, filter.positions) && meetsProminence(c, filter.prominence));
        if (eligible.length) return randomItem(eligible);
    }
    return null;
}

// Loads a player and his season stats by CFBD athlete ID.
// Returns { player, stats } (see getPlayerById for the shape), or null if CFBD has no such athlete.
async function loadPlayer(playerId, env) {
    if (playerId < 0) return null;
    const data = await cfbdGql(`
        query($id: bigint!) {
            athleteByPk(id: $id) { ${ATHLETE_FIELDS} }
        }
    `, { id: playerId }, env);

    if (!data.athleteByPk) return null;
    return { player: data.athleteByPk, stats: await getPlayerStats(playerId, env) };
}

// Fetches a single player by ID from the CFBD GraphQL API.
// Requires a `playerId` query parameter (integer). Returns 400 if missing, 404 if not found.
// Response body:
// { player: { id, firstName, lastName, jersey, position: { abbreviation },
//             athleteTeams: [{ startYear, team: { school } }] },
//   stats: { [category]: { statNames: [String], seasons: [{ season, team, stats: { [statName]: value } }] } } }
export async function getPlayerById(request, env) {
    const playerId = parseInt(new URL(request.url).searchParams.get('playerId'), 10);

    if (!playerId) {
        return new Response(JSON.stringify({ error: 'Missing playerId' }), { status: 400 });
    }

    const loaded = await loadPlayer(playerId, env);
    if (!loaded) {
        return new Response(JSON.stringify({ error: 'Player not found' }), { status: 404 });
    }
    return Response.json(loaded);
}

// Fetches season stats for a player from the CFBD GraphQL API.
// Requires a `playerId` parameter (integer). Returns 400 if missing, 404 if not found.
// A single GraphQL call replaces the previous N parallel REST calls (one per season).
export async function getPlayerStats(playerId, env) {
    let statsData = {};
    if (!playerId) {
        return new Response(JSON.stringify({ error: 'Missing playerId' }), { status: 400 });
    }
    try {
        statsData = await cfbdGql(`
            query($athleteId: bigint!) {
                gamePlayerStat(
                    where: { athleteId: { _eq: $athleteId } },
                    orderBy: {
                        gameTeam: {game: {season: ASC}}
                        playerStatType: {name: ASC}
                    }
                ) {
                    athlete { athleteTeams { startYear team { nickname } } }
                    gameTeam { game { season } }
                    playerStatCategory { name }
                    playerStatType { name }
                    stat
                }
            }
        `, { athleteId: playerId }, env);
    } catch (error) {
        return new Response(JSON.stringify({ error: error }), { status: 404 });
    }
    
    const statMap = {};
    for (const row of statsData.gamePlayerStat) {
        const statName = row.playerStatType.name;
        const season = row.gameTeam.game.season;
        const teams = row.athlete.athleteTeams;
        let key = row.playerStatCategory.name;
        let seasonIdx = -1;
        let seasonObj = {};

        if (key === 'kickReturns') {
            key = 'Kick Returns';
        } else if (key === 'puntReturns') {
            key = 'Punt Returns';
        }

        if (!statMap[key]) {
            // Seasons - Array of {season: String, stats: {statName: statValue}}
            statMap[key] = {statNames: [], seasons: []};
        }
        if (statMap[key].statNames.indexOf(statName) === -1 && statName !== 'PCT') {
            statMap[key].statNames.push(statName);
            
            if (statName === 'FG') {
                statMap[key].statNames.push('FG %');
            } else if (statName === 'XP') {
                statMap[key].statNames.push('XP %');
            }
        }

        seasonIdx = statMap[key].seasons.findIndex(o => o.season === season);
        if (seasonIdx === -1) {
            let teamName = 'N/A';
            let curStartYear = 0;
            seasonIdx = statMap[key].seasons.length;
            
            for (const team of teams) {
                if (team.startYear <= season && team.startYear > curStartYear) {
                    teamName = team.team.nickname;
                    curStartYear = team.startYear;
                }
            }

            seasonObj = {season: season, team: teamName, stats: {}};
        } else {
            seasonObj = statMap[key].seasons[seasonIdx];
        }
        if (!(statName in seasonObj.stats)) {
            if (['C/ATT', 'FG', 'XP'].includes(statName)) {
                seasonObj.stats[statName] = '0/0';

                if (statName === 'FG') {
                    seasonObj.stats['FG %'] = 0;
                } else if (statName === 'XP') {
                    seasonObj.stats['XP %'] = 0;
                }
            } else if (statName === 'PCT') {
                continue;
            } else {
                seasonObj.stats[statName] = 0;
            }
        }
        if (['C/ATT', 'FG', 'XP'].includes(statName)) {
            const seasonSplit = seasonObj.stats[statName].split('/');
            const gameSplit = row.stat.split('/');
            seasonSplit[0] = Number(seasonSplit[0]) + Number(gameSplit[0]);
            seasonSplit[1] = Number(seasonSplit[1]) + Number(gameSplit[1]);
            seasonObj.stats[statName] = seasonSplit.join("/");
        } else if (statName === 'LONG') {
            const long = seasonObj.stats['LONG'];
            seasonObj.stats['LONG'] = long > Number(row.stat) ? long : Number(row.stat);
        } else if (statName === 'AVG') {
            seasonObj.stats['AVG'] = 0;
        } else if (!isNaN(row.stat)) {
            seasonObj.stats[statName] += Number(row.stat);
        }
        statMap[key].seasons[seasonIdx] = seasonObj;
    }
    
    for (const statType in statMap) {
        if (statMap[statType].statNames.includes('AVG')) {
            for (const season of statMap[statType].seasons) {
                const yards = season.stats['YDS'];
                const attempts = season.stats['REC'] || season.stats['CAR'] || season.stats['NO'] || Number(season.stats['C/ATT']?.split('/')[1]);
                season.stats['AVG'] = (yards / attempts).toFixed(1);
            }
        }
        if (statType === 'kicking') {
            for (const season of statMap[statType].seasons) {
                const FGsplit = season.stats['FG'].split('/');
                const XPsplit = season.stats['XP'].split('/');
                
                season.stats['FG %'] = ((Number(FGsplit[0]) / Number(FGsplit[1])) * 100).toFixed(1);
                season.stats['FG %'] = isNaN(season.stats['FG %']) ? 'N/A' : season.stats['FG %'];
                
                season.stats['XP %'] = ((Number(XPsplit[0]) / Number(XPsplit[1])) * 100).toFixed(1);
                season.stats['XP %'] = isNaN(season.stats['XP %']) ? 'N/A' : season.stats['XP %'];
            }
        } else if (statType === 'passing' && statMap[statType].statNames.includes('QBR')) {
            for (const season of statMap[statType].seasons) {
                const s = season.stats;
                const catches = Number(season.stats['C/ATT'].split('/')[0]);
                const att = Number(season.stats['C/ATT'].split('/')[1]);
                s['QBR'] = (((8.4*s['YDS']) + (330*s['TD']) + (100*catches) - (200*s['INT'])) / att).toFixed(1);
            }
        }
    }
    return statMap;
}

export async function getPlayerHighlights(request, env) {
    const { searchParams } = new URL(request.url);
    const firstName = searchParams.get('firstName');
    const lastName  = searchParams.get('lastName');
    const position  = searchParams.get('position') ?? '';
    if (!firstName || !lastName) {
        return new Response(JSON.stringify({ error: 'Missing name params' }), { status: 400 });
    }
    try {
        const videos = await getPlayerVideos(firstName, lastName, position, env);
        return Response.json({ videos });
    } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
    }
}
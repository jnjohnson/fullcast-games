// Pure helpers for the Guys search: filter validation, scope resolution and candidate scoring.
// Nothing here does I/O, so it can be unit tested directly. See guys.js for the CFBD fetchers.

// CFBD per-game player stats start with the 2004 season.
export const FIRST_STATS_SEASON = 2004;

// Search groups the user (or the model) can ask for, mapped to CFBD `position.abbreviation` values.
// CFBD labels positions inconsistently across years (a DE may be listed as DL), so a specific
// position also matches its generic group label.
export const POSITION_GROUPS = {
    QB:  ['QB'],
    RB:  ['RB'],
    FB:  ['FB'],
    WR:  ['WR'],
    TE:  ['TE'],
    OL:  ['OL', 'OT', 'G', 'C'],
    OT:  ['OT', 'OL'],
    G:   ['G', 'OL'],
    C:   ['C', 'OL'],
    DL:  ['DL', 'DE', 'DT', 'NT', 'EDGE'],
    DE:  ['DE', 'EDGE', 'DL'],
    DT:  ['DT', 'NT', 'DL'],
    LB:  ['LB', 'ILB', 'OLB'],
    DB:  ['DB', 'CB', 'S'],
    CB:  ['CB', 'DB'],
    S:   ['S', 'DB'],
    K:   ['PK'],
    P:   ['P'],
    LS:  ['LS'],
    ATH: ['ATH'],
};

// FBS conference names as CFBD's `historicalTeam.conference` spells them, for 2004 on.
export const CONFERENCES = [
    'ACC', 'American Athletic', 'Big 12', 'Big East', 'Big Ten', 'Conference USA',
    'FBS Independents', 'Mid-American', 'Mountain West', 'Pac-10', 'Pac-12', 'SEC',
    'Sun Belt', 'Western Athletic',
];

// Renamed conferences: asking for one also searches its other name.
const CONFERENCE_ALIASES = {
    'Pac-12': ['Pac-10'],
    'Pac-10': ['Pac-12'],
    'American Athletic': ['Big East'],
    'Big East': ['American Athletic'],
};

// any: had stats that season. starter: met a STARTER_BARS mark that season (or was drafted).
// star: drafted to the NFL.
export const PROMINENCE = ['any', 'starter', 'star'];

// Volume stats used to measure playing time, keyed by the name used in a candidate's `volume`.
export const VOLUME_STATS = [
    { key: 'passAtt',    category: 'passing',   type: 'C/ATT' },
    { key: 'carries',    category: 'rushing',   type: 'CAR' },
    { key: 'receptions', category: 'receiving', type: 'REC' },
    { key: 'tackles',    category: 'defensive', type: 'TOT' },
    { key: 'fgAtt',      category: 'kicking',   type: 'FG' },
    { key: 'punts',      category: 'punting',   type: 'NO' },
];

// The single-season total a player needs in at least one volume stat to count as a starter.
export const STARTER_BARS = {
    passAtt:    150,
    carries:    75,
    receptions: 20,
    tackles:    30,
    fgAtt:      10,
    punts:      30,
};

// Positions CFBD records no stats for. Players here can only be found through the draft.
export const NO_STAT_POSITIONS = ['OL', 'OT', 'G', 'C', 'LS'];

// A drafted player with no stats counts for a team-season if he was drafted within this many years after it.
const NO_STAT_DRAFT_WINDOW = 4;

const MAX_SCHOOLS = 10;
const MAX_CONFERENCES = 6;
const MAX_COACHES = 3;
const MAX_POSITIONS = 8;
const MAX_NAME_LENGTH = 60;

// Common names the model or a user might use that differ from CFBD's `school` value.
// Keys are normalized with normalizeName.
const SCHOOL_ALIASES = {
    'miami(fl)':          'Miami',
    'miamiflorida':       'Miami',
    'mississippi':        'Ole Miss',
    'southerncalifornia': 'USC',
    'centralflorida':     'UCF',
    'pitt':               'Pittsburgh',
    'appalachianstate':   'App State',
    'louisianalafayette': 'Louisiana',
    'louisianamonroe':    'UL Monroe',
    'ncstate':            'NC State',
    'northcarolinastate': 'NC State',
};

// Lowercases a school or person name and strips accents, spaces and punctuation, so that
// "San Jose State" matches "San José State" and "Hawaii" matches "Hawai'i".
export function normalizeName(name) {
    return name.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9()&]/g, '');
}

// Returns the season whose stats are the newest available: the current year from August on,
// otherwise the previous year.
export function latestStatsSeason(now = new Date()) {
    return now.getUTCMonth() >= 7 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
}

// Returns [start, start + 1, ..., end].
function range(start, end) {
    return Array.from({ length: Math.max(0, end - start + 1) }, (_, i) => start + i);
}

// Returns up to `max` distinct, trimmed, non-empty strings from `value`, or [] if it isn't an array.
function stringList(value, max) {
    if (!Array.isArray(value)) return [];
    const strings = value.filter(v => typeof v === 'string').map(v => v.trim()).filter(Boolean);
    return [...new Set(strings)].slice(0, max);
}

// Turns untrusted filter input (the model's JSON) into a safe filter. Anything not on an allowlist
// or out of range is dropped, so the result can be used in CFBD queries without further checks.
// `raw` fields: schools, conferences, coaches, positions (string arrays), seasonStart, seasonEnd
// (integers or null) and prominence. `latestSeason` closes open-ended ranges.
// Returns { schools, conferences, coaches, positions, years: number[] | null, prominence }.
// `years` is null when no seasons were given, and may be empty when every given season is before 2004.
export function sanitizeFilter(raw, latestSeason) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const asYear = v => (Number.isInteger(v) && v >= 1869 && v <= 2100 ? v : null);
    let start = asYear(r.seasonStart);
    let end = asYear(r.seasonEnd);
    if (start !== null && end !== null && start > end) [start, end] = [end, start];

    let years = null;
    if (start !== null || end !== null) {
        years = range(Math.max(start ?? FIRST_STATS_SEASON, FIRST_STATS_SEASON), Math.min(end ?? latestSeason, latestSeason));
    }

    return {
        schools:     stringList(r.schools, MAX_SCHOOLS).filter(s => s.length <= MAX_NAME_LENGTH),
        conferences: stringList(r.conferences, MAX_CONFERENCES).filter(c => CONFERENCES.includes(c)),
        coaches:     stringList(r.coaches, MAX_COACHES).filter(c => c.length <= MAX_NAME_LENGTH),
        positions:   stringList(r.positions, MAX_POSITIONS).filter(p => Object.hasOwn(POSITION_GROUPS, p)),
        years,
        prominence:  PROMINENCE.includes(r.prominence) ? r.prominence : 'any',
    };
}

// Query params the Advanced dropdowns send. A search uses either these or the `q` text, never both.
export const ADVANCED_FILTER_PARAMS = ['position', 'school', 'conference', 'year'];

// The dropdowns can select far more values than the model is allowed to return (every school, for
// instance), so their lists are capped separately.
const MAX_DROPDOWN_VALUES = 200;

// Builds a filter from the Advanced dropdown selections in the request's query params (the non-AI
// search). Values go through the same allowlists as the model's output. School and conference are
// mutually exclusive on the page; if both arrive anyway, schools win. Coaches and prominence can't be
// set from the dropdowns, so they're always empty and 'any'.
// Returns the same shape as sanitizeFilter.
export function filterFromParams(params, latestSeason) {
    const list = key => stringList(params.getAll(key), MAX_DROPDOWN_VALUES);
    const schools = list('school').filter(s => s.length <= MAX_NAME_LENGTH);
    const years = [...new Set(params.getAll('year').map(Number))]
        .filter(y => Number.isInteger(y) && y >= FIRST_STATS_SEASON && y <= latestSeason)
        .sort((a, b) => a - b);

    return {
        schools,
        conferences: schools.length ? [] : list('conference').filter(c => CONFERENCES.includes(c)),
        coaches:     [],
        positions:   list('position').filter(p => Object.hasOwn(POSITION_GROUPS, p)),
        years:       years.length ? years : null,
        prominence:  'any',
    };
}

// Returns true if team directory row `team` ({ startYear, endYear }) covers `season`.
function coversSeason(team, season) {
    return team.startYear <= season && (team.endYear ?? Infinity) >= season;
}

// Works out which team-seasons a filter covers.
// `teams` is the team directory: [{ teamId, school, conference, classification, startYear, endYear }],
// one row per stretch of conference membership. `coachSeasons` is [{ teamId, school, season }] for the
// filter's coaches (ignored when the filter names no coaches).
// Rules: coaches limit the scope to their tenures; schools and conferences narrow it further, using
// conference membership in that season; with none of the three, only FBS teams are searched.
// Returns { teamSeasons: [{ teamId, school, season }], unmatchedSchools: string[] }.
export function resolveScope(filter, teams, coachSeasons, latestSeason) {
    const years = new Set(filter.years ?? range(FIRST_STATS_SEASON, latestSeason));
    const directorySchools = new Map(teams.map(t => [normalizeName(t.school), t.school]));
    const schools = new Set();
    const unmatchedSchools = [];
    for (const name of filter.schools) {
        const key = normalizeName(name);
        const school = directorySchools.get(key) ?? SCHOOL_ALIASES[key];
        if (school) schools.add(school);
        else unmatchedSchools.push(name);
    }
    if (filter.schools.length && !schools.size) return { teamSeasons: [], unmatchedSchools };

    const conferences = new Set(filter.conferences.flatMap(c => [c, ...(CONFERENCE_ALIASES[c] ?? [])]));
    const conferenceOf = (teamId, season) => teams.find(t => t.teamId === teamId && coversSeason(t, season))?.conference;

    let candidates;
    if (filter.coaches.length) {
        candidates = coachSeasons;
    } else {
        candidates = [];
        for (const season of years) {
            for (const team of teams) {
                if (!coversSeason(team, season)) continue;
                if (!schools.size && !conferences.size && team.classification !== 'fbs') continue;
                candidates.push({ teamId: team.teamId, school: team.school, season });
            }
        }
    }

    const seen = new Set();
    const teamSeasons = [];
    for (const ts of candidates) {
        const key = `${ts.teamId}:${ts.season}`;
        if (seen.has(key) || !years.has(ts.season)) continue;
        if (schools.size && !schools.has(ts.school)) continue;
        if (conferences.size && !conferences.has(conferenceOf(ts.teamId, ts.season))) continue;
        seen.add(key);
        teamSeasons.push({ teamId: ts.teamId, school: ts.school, season: ts.season });
    }
    return { teamSeasons, unmatchedSchools };
}

// Returns the volume a stat row adds: attempts for "made/attempted" stats, the number otherwise.
function volumeValue(statType, stat) {
    if (statType === 'C/ATT' || statType === 'FG') return Number(String(stat).split('/')[1]) || 0;
    return Number(stat) || 0;
}

// Builds the candidate players for one team-season.
// `statRows` are gamePlayerStat rows ({ athleteId, stat, playerStatCategory, playerStatType, athlete })
// for that team-season, limited to VOLUME_STATS. `draftPicks` are draftPicks rows
// ({ year, collegeAthleteRecord: { id, position } | null }) for the school in the years after `season`.
// Players with stats are marked `drafted` if a pick links to them. Drafted players at NO_STAT_POSITIONS
// with no stats are added too, if they were drafted within NO_STAT_DRAFT_WINDOW years of the season.
// Returns [{ id, position, volume: { [VOLUME_STATS key]: total }, drafted }].
export function buildCandidates(statRows, draftPicks, season) {
    const byId = new Map();
    for (const row of statRows) {
        const stat = VOLUME_STATS.find(s => s.category === row.playerStatCategory?.name && s.type === row.playerStatType?.name);
        if (!stat) continue;
        const id = Number(row.athleteId);
        if (id < 0) continue;
        let candidate = byId.get(id);
        if (!candidate) {
            candidate = { id, position: row.athlete?.position?.abbreviation ?? null, volume: {}, drafted: false };
            byId.set(id, candidate);
        }
        candidate.volume[stat.key] = (candidate.volume[stat.key] ?? 0) + volumeValue(stat.type, row.stat);
    }

    for (const pick of draftPicks) {
        const record = pick.collegeAthleteRecord;
        if (!record) continue;
        const id = Number(record.id);
        const candidate = byId.get(id);
        const position = record.position?.abbreviation ?? null;
        if (candidate) {
            candidate.drafted = true;
        } else if (NO_STAT_POSITIONS.includes(position) && pick.year > season && pick.year - season <= NO_STAT_DRAFT_WINDOW) {
            byId.set(id, { id, position, volume: {}, drafted: true });
        }
    }
    return [...byId.values()];
}

// Returns true if `candidate` (from buildCandidates) is at least as prominent as `prominence`.
export function meetsProminence(candidate, prominence) {
    if (prominence === 'star') return candidate.drafted;
    if (prominence === 'starter') {
        return candidate.drafted
            || Object.entries(STARTER_BARS).some(([key, bar]) => (candidate.volume[key] ?? 0) >= bar);
    }
    return true;
}

// Returns true if `candidate` plays one of the filter's position groups, or the filter has none.
export function matchesPositions(candidate, positions) {
    if (!positions.length) return true;
    return positions.some(p => POSITION_GROUPS[p]?.includes(candidate.position));
}

// Formats sorted years as ranges, e.g. [2008, 2009, 2010, 2014] → "2008–2010, 2014".
export function formatYears(years) {
    const parts = [];
    let start = years[0];
    for (let i = 1; i <= years.length; i++) {
        if (years[i] !== years[i - 1] + 1) {
            parts.push(start === years[i - 1] ? `${start}` : `${start}–${years[i - 1]}`);
            start = years[i];
        }
    }
    return parts.join(', ');
}

const PROMINENCE_LABELS = { any: 'Any players', starter: 'Starters', star: 'Stars (NFL draft picks)' };

// Builds the "Searching for: ..." line shown under the search box. It's made only from validated
// filter values and CFBD coach names, never from the model's own text.
// `coachNames` are the full names of the coaches CFBD matched.
export function describeFilter(filter, coachNames = []) {
    const parts = [PROMINENCE_LABELS[filter.prominence]];
    if (filter.positions.length) parts.push(filter.positions.join(', '));
    if (filter.schools.length) parts.push(filter.schools.join(', '));
    if (filter.conferences.length) parts.push(filter.conferences.join(', '));
    if (coachNames.length) parts.push(`under ${coachNames.join(' or ')}`);
    if (filter.years?.length) parts.push(formatYears(filter.years));
    return parts.join(' · ');
}

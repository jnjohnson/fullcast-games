import { describe, it, expect } from "vitest";
import {
    FIRST_STATS_SEASON, sanitizeFilter, filterFromParams, resolveScope, buildCandidates,
    meetsProminence, matchesPositions, formatYears, describeFilter, latestStatsSeason, normalizeName,
} from "../server/guysFilters.js";

const LATEST = 2026;

// An empty sanitized filter, with overrides.
function makeFilter(overrides = {}) {
    return { schools: [], conferences: [], coaches: [], positions: [], years: null, prominence: "any", ...overrides };
}

// Team directory rows in the shape getTeamDirectory returns.
const TEAMS = [
    { teamId: 130, school: "Michigan", conference: "Big Ten", classification: "fbs", startYear: 1953, endYear: null },
    { teamId: 254, school: "Utah", conference: "Mountain West", classification: "fbs", startYear: 1999, endYear: 2010 },
    { teamId: 254, school: "Utah", conference: "Pac-12", classification: "fbs", startYear: 2011, endYear: 2023 },
    { teamId: 254, school: "Utah", conference: "Big 12", classification: "fbs", startYear: 2024, endYear: null },
    { teamId: 256, school: "James Madison", conference: "CAA", classification: "fcs", startYear: 2010, endYear: 2021 },
    { teamId: 256, school: "James Madison", conference: "Sun Belt", classification: "fbs", startYear: 2022, endYear: null },
    { teamId: 62, school: "Hawai'i", conference: "Mountain West", classification: "fbs", startYear: 2012, endYear: null },
];

// gamePlayerStat row in the shape getTeamSeasonCandidates fetches.
function statRow(athleteId, category, type, stat, position = "QB") {
    return {
        athleteId,
        stat: String(stat),
        playerStatCategory: { name: category },
        playerStatType: { name: type },
        athlete: { position: { abbreviation: position } },
    };
}

describe("sanitizeFilter", () => {
    it("keeps valid values", () => {
        const filter = sanitizeFilter({
            understood: true,
            schools: ["Michigan"],
            conferences: ["Big Ten"],
            coaches: ["Rich Rodriguez"],
            positions: ["QB", "OL"],
            seasonStart: 2008,
            seasonEnd: 2010,
            prominence: "starter",
        }, LATEST);
        expect(filter).toEqual({
            schools: ["Michigan"],
            conferences: ["Big Ten"],
            coaches: ["Rich Rodriguez"],
            positions: ["QB", "OL"],
            years: [2008, 2009, 2010],
            prominence: "starter",
        });
    });

    it("drops values that aren't on an allowlist", () => {
        const filter = sanitizeFilter({
            conferences: ["Big Ten", "Big Twelve", "'; DROP TABLE"],
            positions: ["QB", "QUARTERBACK", "__proto__"],
            prominence: "legendary",
        }, LATEST);
        expect(filter.conferences).toEqual(["Big Ten"]);
        expect(filter.positions).toEqual(["QB"]);
        expect(filter.prominence).toBe("any");
    });

    it("ignores wrong types and caps list lengths", () => {
        const filter = sanitizeFilter({
            schools: "Michigan",
            coaches: Array.from({ length: 10 }, (_, i) => `Coach ${i}`),
            seasonStart: "2010",
        }, LATEST);
        expect(filter.schools).toEqual([]);
        expect(filter.coaches).toHaveLength(3);
        expect(filter.years).toBeNull();
    });

    it("drops names longer than 60 characters", () => {
        expect(sanitizeFilter({ schools: ["x".repeat(61), "Utah"] }, LATEST).schools).toEqual(["Utah"]);
    });

    it("handles non-object input", () => {
        expect(sanitizeFilter(null, LATEST)).toEqual(makeFilter());
        expect(sanitizeFilter("hello", LATEST)).toEqual(makeFilter());
    });

    it("clamps seasons to the stats range and closes open ranges", () => {
        expect(sanitizeFilter({ seasonStart: 2000, seasonEnd: 2005 }, LATEST).years).toEqual([2004, 2005]);
        expect(sanitizeFilter({ seasonStart: 2024, seasonEnd: null }, LATEST).years).toEqual([2024, 2025, 2026]);
        expect(sanitizeFilter({ seasonStart: null, seasonEnd: 2005 }, LATEST).years).toEqual([2004, 2005]);
    });

    it("swaps a reversed range", () => {
        expect(sanitizeFilter({ seasonStart: 2010, seasonEnd: 2008 }, LATEST).years).toEqual([2008, 2009, 2010]);
    });

    it("returns no years for a range entirely before stats begin", () => {
        expect(sanitizeFilter({ seasonStart: 1990, seasonEnd: 1995 }, LATEST).years).toEqual([]);
    });
});

describe("filterFromParams", () => {
    it("builds a filter from dropdown selections", () => {
        const params = new URLSearchParams("position=WR&position=TE&school=Michigan&year=2012&year=2010&year=1999&year=2010");
        expect(filterFromParams(params, LATEST)).toEqual(makeFilter({
            positions: ["WR", "TE"],
            schools: ["Michigan"],
            years: [2010, 2012],
        }));
    });

    it("returns an empty filter when nothing is selected", () => {
        expect(filterFromParams(new URLSearchParams(), LATEST)).toEqual(makeFilter());
    });

    it("drops values that aren't on an allowlist", () => {
        const filter = filterFromParams(new URLSearchParams("position=XX&conference=Nope&conference=SEC&year=abc"), LATEST);
        expect(filter).toEqual(makeFilter({ conferences: ["SEC"] }));
    });

    it("lets schools win when both schools and conferences are sent", () => {
        const filter = filterFromParams(new URLSearchParams("school=Utah&conference=SEC"), LATEST);
        expect(filter).toMatchObject({ schools: ["Utah"], conferences: [] });
    });

    it("allows more selections than the model may return", () => {
        const params = new URLSearchParams(Array.from({ length: 50 }, (_, i) => ["school", `School ${i}`]));
        expect(filterFromParams(params, LATEST).schools).toHaveLength(50);
    });
});

describe("resolveScope", () => {
    it("searches only FBS teams when no school, conference or coach is given", () => {
        const { teamSeasons } = resolveScope(makeFilter({ years: [2021, 2022] }), TEAMS, [], LATEST);
        const jmu = teamSeasons.filter(ts => ts.school === "James Madison").map(ts => ts.season);
        expect(jmu).toEqual([2022]);
        expect(teamSeasons.filter(ts => ts.school === "Michigan")).toHaveLength(2);
    });

    it("includes FCS seasons for a named school", () => {
        const { teamSeasons } = resolveScope(makeFilter({ schools: ["James Madison"], years: [2020, 2021, 2022] }), TEAMS, [], LATEST);
        expect(teamSeasons.map(ts => ts.season)).toEqual([2020, 2021, 2022]);
    });

    it("matches school names loosely", () => {
        const { teamSeasons, unmatchedSchools } = resolveScope(
            makeFilter({ schools: ["hawaii", "Atlantis"], years: [2015] }), TEAMS, [], LATEST);
        expect(teamSeasons).toEqual([{ teamId: 62, school: "Hawai'i", season: 2015 }]);
        expect(unmatchedSchools).toEqual(["Atlantis"]);
    });

    it("returns nothing when no named school matches", () => {
        const scope = resolveScope(makeFilter({ schools: ["Atlantis"] }), TEAMS, [], LATEST);
        expect(scope).toEqual({ teamSeasons: [], unmatchedSchools: ["Atlantis"] });
    });

    it("uses conference membership in each season", () => {
        const { teamSeasons } = resolveScope(makeFilter({ conferences: ["Pac-12"], years: [2010, 2011, 2024] }), TEAMS, [], LATEST);
        expect(teamSeasons).toEqual([{ teamId: 254, school: "Utah", season: 2011 }]);
    });

    it("treats renamed conferences as the same conference", () => {
        const teams = [{ teamId: 1, school: "Oregon", conference: "Pac-10", classification: "fbs", startYear: 1978, endYear: 2010 }];
        const { teamSeasons } = resolveScope(makeFilter({ conferences: ["Pac-12"], years: [2010] }), teams, [], LATEST);
        expect(teamSeasons).toHaveLength(1);
    });

    it("limits a coach search to his seasons, narrowed by school", () => {
        const coachSeasons = [
            { teamId: 254, school: "West Virginia", season: 2007 },
            { teamId: 130, school: "Michigan", season: 2008 },
            { teamId: 130, school: "Michigan", season: 2009 },
            { teamId: 130, school: "Michigan", season: 2010 },
        ];
        const { teamSeasons } = resolveScope(makeFilter({ coaches: ["Rich Rodriguez"], schools: ["Michigan"] }), TEAMS, coachSeasons, LATEST);
        expect(teamSeasons.map(ts => ts.season)).toEqual([2008, 2009, 2010]);
    });

    it("de-duplicates team-seasons shared by two coaches", () => {
        const coachSeasons = [
            { teamId: 130, school: "Michigan", season: 2015 },
            { teamId: 130, school: "Michigan", season: 2015 },
        ];
        const { teamSeasons } = resolveScope(makeFilter({ coaches: ["A B", "C D"] }), TEAMS, coachSeasons, LATEST);
        expect(teamSeasons).toHaveLength(1);
    });

    it("drops coach seasons outside the requested years", () => {
        const coachSeasons = [{ teamId: 84, school: "Indiana", season: 2024 }, { teamId: 84, school: "Indiana", season: 2025 }];
        const { teamSeasons } = resolveScope(makeFilter({ coaches: ["Curt Cignetti"], years: [2025] }), TEAMS, coachSeasons, LATEST);
        expect(teamSeasons).toEqual([{ teamId: 84, school: "Indiana", season: 2025 }]);
    });
});

describe("buildCandidates", () => {
    it("sums volume stats per player, counting attempts for made/attempted stats", () => {
        const candidates = buildCandidates([
            statRow(1, "passing", "C/ATT", "20/30"),
            statRow(1, "passing", "C/ATT", "15/25"),
            statRow(1, "rushing", "CAR", 8),
            statRow(2, "kicking", "FG", "2/3", "PK"),
            statRow(3, "rushing", "YDS", 100, "RB"),
        ], [], 2010);
        expect(candidates).toEqual([
            { id: 1, position: "QB", volume: { passAtt: 55, carries: 8 }, drafted: false },
            { id: 2, position: "PK", volume: { fgAtt: 3 }, drafted: false },
        ]);
    });

    it("marks drafted players and adds drafted linemen who have no stats", () => {
        const candidates = buildCandidates([statRow(1, "receiving", "REC", 5, "WR")], [
            { year: 2012, collegeAthleteRecord: { id: 1, position: { abbreviation: "WR" } } },
            { year: 2012, collegeAthleteRecord: { id: 2, position: { abbreviation: "OT" } } },
            { year: 2016, collegeAthleteRecord: { id: 3, position: { abbreviation: "C" } } },
            { year: 2012, collegeAthleteRecord: { id: 4, position: { abbreviation: "CB" } } },
            { year: 2012, collegeAthleteRecord: null },
        ], 2010);
        expect(candidates).toEqual([
            { id: 1, position: "WR", volume: { receptions: 5 }, drafted: true },
            { id: 2, position: "OT", volume: {}, drafted: true },
        ]);
    });
});

describe("meetsProminence", () => {
    const backup = { volume: { carries: 20 }, drafted: false };
    const starter = { volume: { carries: 80 }, drafted: false };
    const draftee = { volume: {}, drafted: true };

    it("lets anyone through for 'any'", () => {
        expect(meetsProminence(backup, "any")).toBe(true);
    });

    it("needs a starter bar or the draft for 'starter'", () => {
        expect(meetsProminence(backup, "starter")).toBe(false);
        expect(meetsProminence(starter, "starter")).toBe(true);
        expect(meetsProminence(draftee, "starter")).toBe(true);
    });

    it("needs the draft for 'star'", () => {
        expect(meetsProminence(starter, "star")).toBe(false);
        expect(meetsProminence(draftee, "star")).toBe(true);
    });
});

describe("matchesPositions", () => {
    it("matches any position when none are given", () => {
        expect(matchesPositions({ position: "LS" }, [])).toBe(true);
    });

    it("matches group members and generic labels", () => {
        expect(matchesPositions({ position: "EDGE" }, ["DL"])).toBe(true);
        expect(matchesPositions({ position: "DL" }, ["DE"])).toBe(true);
        expect(matchesPositions({ position: "PK" }, ["K"])).toBe(true);
        expect(matchesPositions({ position: "WR" }, ["QB", "RB"])).toBe(false);
        expect(matchesPositions({ position: null }, ["QB"])).toBe(false);
    });
});

describe("formatYears", () => {
    it("collapses consecutive years", () => {
        expect(formatYears([2008, 2009, 2010, 2014, 2016, 2017])).toBe("2008–2010, 2014, 2016–2017");
        expect(formatYears([2012])).toBe("2012");
    });
});

describe("describeFilter", () => {
    it("lists the validated filter and the matched coach names", () => {
        const filter = makeFilter({ prominence: "starter", positions: ["QB"], schools: ["Michigan"] });
        expect(describeFilter(filter, ["Rich Rodriguez"])).toBe("Starters · QB · Michigan · under Rich Rodriguez");
    });

    it("includes years", () => {
        expect(describeFilter(makeFilter({ years: [2010, 2011] }))).toBe("Any players · 2010–2011");
    });
});

describe("latestStatsSeason", () => {
    it("uses the current year from August on", () => {
        expect(latestStatsSeason(new Date(Date.UTC(2026, 7, 1)))).toBe(2026);
        expect(latestStatsSeason(new Date(Date.UTC(2027, 0, 10)))).toBe(2026);
        expect(latestStatsSeason(new Date(Date.UTC(2027, 6, 31)))).toBe(2026);
    });
});

describe("normalizeName", () => {
    it("ignores case, accents and punctuation", () => {
        expect(normalizeName("San José State")).toBe(normalizeName("san jose state"));
        expect(normalizeName("Hawai'i")).toBe("hawaii");
        expect(FIRST_STATS_SEASON).toBe(2004);
    });
});

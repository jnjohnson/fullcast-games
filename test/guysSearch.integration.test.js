import { env } from "cloudflare:test";
import { describe, it, expect, vi, beforeEach } from "vitest";
import worker from "../server/index.js";
import { searchPlayers, MAX_QUERY_LENGTH } from "../server/guys.js";
import * as cfbd from "../server/cfbd.js";
import * as parser from "../server/guysParser.js";

vi.mock("../server/cfbd.js");
vi.mock("../server/guysParser.js");

// Mock env: cfbdGql and the parser are mocked, CFBD_CACHE is the real test KV binding.
function mockEnv(extra = {}) {
    return { CFBD_TOKEN: "Bearer test", ANTHROPIC_API_KEY: "test", CFBD_CACHE: env.CFBD_CACHE, ...extra };
}

function search(query = "") {
    return new Request(`http://fake-host/api/guys/search${query}`);
}

const TEAMS = [
    { id: 130, school: "Michigan", conference: "Big Ten", classification: "fbs", startYear: 1953, endYear: null },
];

const RICH_ROD = {
    firstName: "Rich",
    lastName: "Rodriguez",
    seasons: [
        { year: 2007, team: { teamId: 277, school: "West Virginia" } },
        { year: 2009, team: { teamId: 130, school: "Michigan" } },
    ],
};

// Volume stat rows for Michigan: a starting QB (id 1) and a backup WR (id 2).
const MICHIGAN_STATS = [
    { athleteId: 1, stat: "180/300", playerStatCategory: { name: "passing" }, playerStatType: { name: "C/ATT" }, athlete: { position: { abbreviation: "QB" } } },
    { athleteId: 2, stat: "5", playerStatCategory: { name: "receiving" }, playerStatType: { name: "REC" }, athlete: { position: { abbreviation: "WR" } } },
];

function athlete(id) {
    return {
        id,
        firstName: id === 1 ? "Tate" : "Backup",
        lastName: id === 1 ? "Forcier" : "Receiver",
        jersey: 5,
        position: { abbreviation: id === 1 ? "QB" : "WR" },
        athleteTeams: [{ startYear: 2009, team: { school: "Michigan" } }],
    };
}

// Answers cfbdGql by query, since the team directory and coach lookups run in parallel.
function mockCfbd({ coaches = [RICH_ROD], stats = MICHIGAN_STATS } = {}) {
    cfbd.cfbdGql.mockImplementation(async (query, variables) => {
        if (query.includes("historicalTeam(")) return { historicalTeam: TEAMS };
        if (query.includes("coach(")) return { coach: coaches };
        if (query.includes("draftPicks(")) return { gamePlayerStat: stats, draftPicks: [] };
        if (query.includes("athleteByPk")) return { athleteByPk: athlete(variables.id) };
        if (query.includes("gamePlayerStat(")) return { gamePlayerStat: [] };
        throw new Error(`Unexpected query: ${query}`);
    });
}

function parsed(overrides = {}) {
    return {
        filter: {
            understood: true,
            schools: [],
            conferences: [],
            coaches: [],
            positions: [],
            seasonStart: null,
            seasonEnd: null,
            prominence: "any",
            ...overrides,
        },
    };
}

beforeEach(async () => {
    vi.clearAllMocks();
    const { keys } = await env.CFBD_CACHE.list({ prefix: "guys:" });
    await Promise.all(keys.map(({ name }) => env.CFBD_CACHE.delete(name)));
});

describe("searchPlayers", () => {
    it("returns a random player without calling the parser when there's no query", async () => {
        mockCfbd();
        const res = await searchPlayers(search(), mockEnv());
        expect(res.status).toBe(200);

        const body = await res.json();
        expect([1, 2]).toContain(body.player.id);
        expect(body.stats).toBeDefined();
        expect(body.interpretation).toBe("Any players");
        expect(parser.parseGuysQuery).not.toHaveBeenCalled();
    });

    it("searches a coach's tenure at the named school, for starters only", async () => {
        mockCfbd();
        parser.parseGuysQuery.mockResolvedValueOnce(parsed({
            schools: ["Michigan"], coaches: ["Rich Rodriguez"], prominence: "starter",
        }));

        const res = await searchPlayers(search("?q=Prominent%20Michigan%20players%20from%20the%20Rich%20Rod%20era"), mockEnv());
        expect(res.status).toBe(200);

        const body = await res.json();
        expect(body.player.id).toBe(1);
        expect(body.interpretation).toBe("Starters · Michigan · under Rich Rodriguez");

        const teamSeasonCall = cfbd.cfbdGql.mock.calls.find(([q]) => q.includes("draftPicks("));
        expect(teamSeasonCall[1].stats.gameTeam).toEqual({ teamId: { _eq: 130 }, game: { season: { _eq: 2009 } } });
    });

    it("caches parses by lowercased query", async () => {
        mockCfbd();
        parser.parseGuysQuery.mockResolvedValueOnce(parsed({ positions: ["QB"] }));

        await searchPlayers(search("?q=Michigan%20QBs"), mockEnv());
        const res = await searchPlayers(search("?q=michigan%20qbs"), mockEnv());
        expect(res.status).toBe(200);
        expect(parser.parseGuysQuery).toHaveBeenCalledTimes(1);
    });

    it("searches with the Advanced dropdowns alone, without calling the parser", async () => {
        mockCfbd();

        const res = await searchPlayers(search("?school=Michigan&position=WR&year=2009"), mockEnv());
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.player.id).toBe(2);
        expect(body.interpretation).toBe("Any players · WR · Michigan · 2009");
        expect(parser.parseGuysQuery).not.toHaveBeenCalled();
    });

    it("returns 400 when text and Advanced dropdowns are sent together", async () => {
        const res = await searchPlayers(search("?q=Michigan%20guys&position=WR"), mockEnv());
        expect(res.status).toBe(400);
        expect(parser.parseGuysQuery).not.toHaveBeenCalled();
        expect(cfbd.cfbdGql).not.toHaveBeenCalled();
    });

    it("returns 422 and caches the result when the query isn't understood", async () => {
        parser.parseGuysQuery.mockResolvedValueOnce({ filter: { understood: false } });

        const first = await searchPlayers(search("?q=write%20me%20a%20poem"), mockEnv());
        expect(first.status).toBe(422);
        const second = await searchPlayers(search("?q=write%20me%20a%20poem"), mockEnv());
        expect(second.status).toBe(422);
        expect(parser.parseGuysQuery).toHaveBeenCalledTimes(1);
    });

    it("returns 422 when the model refuses", async () => {
        parser.parseGuysQuery.mockResolvedValueOnce({ refused: true });
        const res = await searchPlayers(search("?q=something"), mockEnv());
        expect(res.status).toBe(422);
    });

    it("returns 503 when the parser fails", async () => {
        parser.parseGuysQuery.mockRejectedValueOnce(new Error("API down"));
        const res = await searchPlayers(search("?q=Michigan%20QBs"), mockEnv());
        expect(res.status).toBe(503);
    });

    it("returns 400 for a query that's too long", async () => {
        const res = await searchPlayers(search(`?q=${"a".repeat(MAX_QUERY_LENGTH + 1)}`), mockEnv());
        expect(res.status).toBe(400);
        expect(parser.parseGuysQuery).not.toHaveBeenCalled();
    });

    it("returns 429 without calling the parser when rate limited", async () => {
        const limiter = { limit: vi.fn(async () => ({ success: false })) };
        const res = await searchPlayers(search("?q=Michigan%20QBs"), mockEnv({ GUYS_PARSE_LIMITER: limiter }));
        expect(res.status).toBe(429);
        expect(parser.parseGuysQuery).not.toHaveBeenCalled();
    });

    it("returns 404 for a coach CFBD doesn't know", async () => {
        mockCfbd({ coaches: [] });
        parser.parseGuysQuery.mockResolvedValueOnce(parsed({ coaches: ["Fake Coach"] }));

        const res = await searchPlayers(search("?q=guys%20who%20played%20for%20Fake%20Coach"), mockEnv());
        expect(res.status).toBe(404);
        expect((await res.json()).error).toContain("Fake Coach");
    });

    it("returns 404 with the interpretation when no player matches", async () => {
        mockCfbd();
        parser.parseGuysQuery.mockResolvedValueOnce(parsed({ positions: ["P"] }));

        const res = await searchPlayers(search("?q=Michigan%20punters"), mockEnv());
        expect(res.status).toBe(404);
        const body = await res.json();
        expect(body.error).toBeDefined();
        expect(body.interpretation).toBe("Any players · P");
    });
});

describe("Routing", () => {
    it("routes /api/guys/search", async () => {
        mockCfbd();
        const res = await worker.fetch(search(), mockEnv());
        expect(res.status).toBe(200);
    });

    it("no longer serves /api/guys/random-player", async () => {
        const res = await worker.fetch(new Request("http://fake-host/api/guys/random-player"), mockEnv());
        expect(res.status).toBe(404);
    });
});

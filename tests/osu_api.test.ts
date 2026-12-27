import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { getBeatmap, getBeatmapScores, searchBeatmapsets } from "../src/core/requests/osu_api"

vi.mock("../src/core/requests/osu_oauth", () => ({
    getAccessToken: vi.fn().mockResolvedValue("test-token")
}))

/** raw beatmap payload as returned by the osu! API, with an overridable rank status (integer or string form) */
function rawBeatmap(ranked: number | string): Record<string, unknown> {
    return {
        beatmapset_id: 789,
        difficulty_rating: 5.5,
        id: 123456,
        mode: "osu",
        total_length: 240,
        user_id: 100,
        version: "Hard",
        max_combo: 500,
        accuracy: 8,
        ar: 9,
        bpm: 180,
        cs: 4,
        drain: 6,
        ranked,
        playcount: 1000
    }
}

beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn())
})

afterEach(() => {
    vi.unstubAllGlobals()
})

describe("getBeatmap", () => {
    it("maps the ranked status integer to its display name", async () => {
        const statuses: [number, string][] = [
            [-2, "Graveyard"],
            [-1, "WIP"],
            [0, "Pending"],
            [1, "Ranked"],
            [2, "Approved"],
            [3, "Qualified"],
            [4, "Loved"]
        ]
        for (const [ranked, label] of statuses) {
            vi.mocked(fetch).mockResolvedValueOnce({
                ok: true,
                json: async () => rawBeatmap(ranked)
            } as Response)
            const result = await getBeatmap(123456)
            expect(result.error).toBe(false)
            if (!result.error) {
                expect(result.data.status).toBe(label)
            }
        }
    })

    it("maps the string status form to its display name", async () => {
        const statuses: [string, string][] = [
            ["graveyard", "Graveyard"],
            ["wip", "WIP"],
            ["pending", "Pending"],
            ["ranked", "Ranked"],
            ["approved", "Approved"],
            ["qualified", "Qualified"],
            ["loved", "Loved"]
        ]
        for (const [ranked, label] of statuses) {
            vi.mocked(fetch).mockResolvedValueOnce({
                ok: true,
                json: async () => rawBeatmap(ranked)
            } as Response)
            const result = await getBeatmap(123456)
            expect(result.error).toBe(false)
            if (!result.error) {
                expect(result.data.status).toBe(label)
            }
        }
    })

    it("returns null status for unknown ranked values", async () => {
        for (const ranked of [99, "someFutureStatus"]) {
            vi.mocked(fetch).mockResolvedValueOnce({
                ok: true,
                json: async () => rawBeatmap(ranked)
            } as Response)
            const result = await getBeatmap(123456)
            expect(result.error).toBe(false)
            if (!result.error) {
                expect(result.data.status).toBeNull()
            }
        }
    })

    it("strips the raw ranked integer from the parsed beatmap", async () => {
        vi.mocked(fetch).mockResolvedValueOnce({
            ok: true,
            json: async () => rawBeatmap(1)
        } as Response)
        const result = await getBeatmap(123456)
        expect(result.error).toBe(false)
        if (!result.error) {
            expect("ranked" in result.data).toBe(false)
        }
    })
})

describe("getBeatmapScores", () => {
    /** a lazer (solo_score) score as returned at API version 20220705: lazer-keyed statistics, total_score/legacy_total_score fields */
    const lazerScore = {
        id: 7695685202,
        user_id: 7627844,
        accuracy: 0.967326,
        mods: [{ acronym: "HR" }],
        max_combo: 583,
        pp: 501.732,
        ended_at: "2026-10-14T20:00:06Z",
        statistics: {
            ok: 53,
            meh: 3,
            miss: 20,
            great: 1580,
            ignore_hit: 278,
            ignore_miss: 20,
            large_bonus: 6,
            small_bonus: 29,
            large_tick_hit: 51,
            slider_tail_hit: 277
        },
        total_score: 690631,
        total_score_without_mods: 633606,
        classic_total_score: 61754762,
        legacy_total_score: 0,
        legacy_score_id: null,
        type: "solo_score",
        user: { username: "Mahmood" }
    }

    it("parses lazer scores with lazer-keyed statistics (x-api-version 20220705)", async () => {
        vi.mocked(fetch).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ scores: [lazerScore] })
        } as Response)
        const result = await getBeatmapScores(123456, "osu")
        expect(result.error).toBe(false)
        if (!result.error) {
            expect(result.data.scores).toHaveLength(1)
            const score = result.data.scores[0]!
            expect(score.statistics?.miss).toBe(20)
            expect(score.is_stable).toBe(false)
            expect(score.statistics).toEqual(lazerScore.statistics)
        }
    })
})

describe("searchBeatmapsets", () => {
    it("sends integer mode, s=any, nsfw=true, and parses beatmapsets with embedded beatmaps", async () => {
        vi.mocked(fetch).mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                beatmapsets: [
                    {
                        artist: "Golec uOrkiestra",
                        artist_unicode: "Golec uOrkiestra",
                        creator: "fartownik",
                        title: "Slodycze",
                        title_unicode: "Słodycze",
                        ranked_date: null,
                        beatmaps: [{ id: 123456, version: "Bracia Raikownik", beatmapset_id: 789, mode: "osu" }]
                    }
                ]
            })
        } as Response)

        const result = await searchBeatmapsets("Golec uOrkiestra Słodycze", "osu")

        const requestedUrl = new URL(vi.mocked(fetch).mock.calls[0]![0] as string)
        expect(requestedUrl.pathname).toBe("/api/v2/beatmapsets/search")
        expect(requestedUrl.searchParams.get("q")).toBe("Golec uOrkiestra Słodycze")
        expect(requestedUrl.searchParams.get("m")).toBe("0")
        expect(requestedUrl.searchParams.get("s")).toBe("any")
        expect(requestedUrl.searchParams.get("nsfw")).toBe("true")
        expect(requestedUrl.searchParams.get("c")).toBeNull()

        expect(result.error).toBe(false)
        if (!result.error) {
            expect(result.data.beatmapsets).toHaveLength(1)
            expect(result.data.beatmapsets[0]!.beatmaps[0]!.id).toBe(123456)
        }
    })

    it("includes c=converts and the integer mode for non-standard modes", async () => {
        const modeInts: [Parameters<typeof searchBeatmapsets>[1], string][] = [
            ["taiko", "1"],
            ["fruits", "2"],
            ["mania", "3"]
        ]

        for (const [mode, expectedInt] of modeInts) {
            vi.mocked(fetch).mockResolvedValueOnce({
                ok: true,
                json: async () => ({ beatmapsets: [] })
            } as Response)

            await searchBeatmapsets("Artist Title", mode)

            const lastCall = vi.mocked(fetch).mock.calls.at(-1)!
            const requestedUrl = new URL(lastCall[0] as string)
            expect(requestedUrl.searchParams.get("m")).toBe(expectedInt)
            expect(requestedUrl.searchParams.get("c")).toBe("converts")
        }
    })
})

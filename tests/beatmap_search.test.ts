import { describe, it, expect, vi, beforeEach } from "vitest"
import { searchBeatmap } from "../src/core/scorepost/beatmap_search"
import * as osuApi from "../src/core/requests/osu_api"
import type { BeatmapExtended, BeatmapsetSearchItem, Score } from "../src/core/requests/osu_api"

// mock the osu! API module so no real requests are made; every test sets the mocks it needs
vi.mock("../src/core/requests/osu_api")

function makeBeatmap(overrides: Partial<BeatmapExtended> = {}): BeatmapExtended {
    return {
        beatmapset_id: 789,
        difficulty_rating: 5.5,
        id: 123456,
        mode: "osu",
        total_length: 240,
        user_id: 100,
        version: "Hard",
        accuracy: 8,
        ar: 9,
        bpm: 180,
        cs: 4,
        drain: 6,
        status: "Ranked",
        playcount: 1000,
        ...overrides
    }
}

/** the score's map display string is `${beatmapset.artist} - ${beatmapset.title} [${beatmap.version}]` */
function embeddedBeatmap(id: number, version: string, mode = "osu") {
    return { id, version, beatmapset_id: 123456, mode }
}

function makeSearchSet(overrides: Partial<BeatmapsetSearchItem> = {}): BeatmapsetSearchItem {
    return {
        artist: "Artist",
        creator: "Mapper",
        title: "Title",
        ranked_date: null,
        beatmaps: [embeddedBeatmap(123456, "Hard")],
        ...overrides
    }
}

function makeScore(overrides: Partial<Score> = {}): Score {
    return {
        id: 456,
        legacy_score_id: null,
        has_replay: true,
        user_id: 1,
        username: "TestPlayer",
        accuracy: 0.99,
        mods: [],
        max_combo: 500,
        pp: 100,
        ended_at: new Date().toISOString(),
        statistics: null,
        total_score: 1000000,
        is_stable: false,
        beatmap: embeddedBeatmap(123456, "Hard"),
        beatmapset: { artist: "Artist", creator: "Mapper", title: "Title", ranked_date: null },
        ...overrides
    }
}

const MATCHING_MAP = "Artist - Title [Hard]"

beforeEach(() => {
    vi.clearAllMocks()
    // defaults: no scores or search results anywhere, getBeatmap echoes the requested id
    vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: false, data: [] })
    vi.mocked(osuApi.getUserRecentScores).mockResolvedValue({ error: false, data: [] })
    vi.mocked(osuApi.searchBeatmapsets).mockResolvedValue({ error: false, data: { beatmapsets: [] } })
    vi.mocked(osuApi.getBeatmap).mockImplementation(async (id: number) => ({ error: false, data: makeBeatmap({ id }) }))
})

describe("searchBeatmap", () => {
    it("finds a matching beatmap in the player's best scores", async () => {
        vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: false, data: [makeScore()] })

        const result = await searchBeatmap(1, MATCHING_MAP, "osu")

        expect(result.beatmap?.id).toBe(123456)
        // the top play is the first best score, from the same request
        expect(result.topPlay?.beatmap?.id).toBe(123456)
        // the matched score is the play the beatmap was found through
        expect(result.matchedScore?.beatmap?.id).toBe(123456)
        // found in best scores, no need to look at recent plays or osu!-wide search
        expect(osuApi.getUserRecentScores).not.toHaveBeenCalled()
        expect(osuApi.searchBeatmapsets).not.toHaveBeenCalled()
    })

    it("passes the player id and gamemode through to the API calls", async () => {
        vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: false, data: [makeScore()] })

        await searchBeatmap(42, MATCHING_MAP, "mania")

        expect(osuApi.getUserBestScores).toHaveBeenCalledWith(42, "mania", 100)
        expect(osuApi.getBeatmap).toHaveBeenCalledWith(123456)
    })

    it("matches case-insensitively and in both partial directions", async () => {
        // case-insensitive exact match
        vi.mocked(osuApi.getUserBestScores).mockResolvedValueOnce({ error: false, data: [makeScore()] })
        expect((await searchBeatmap(1, "artist - title [hard]", "osu")).beatmap?.id).toBe(123456)

        // title shorter than the API string:
        // FREEDOM DiVE case, where the set title holds a bracket so the regex capture "… - FREEDOM DiVE [METAL DIMENSIONS]" stops before the real "[Extra]" difficulty
        vi.mocked(osuApi.getUserBestScores).mockResolvedValueOnce({ error: false, data: [makeScore()] })
        expect((await searchBeatmap(1, "Artist - Tit", "osu")).beatmap?.id).toBe(123456)

        // API string shorter than the title: defensive reverse direction, matchesBeatmap also accepts the title containing the API string
        vi.mocked(osuApi.getUserBestScores).mockResolvedValueOnce({ error: false, data: [makeScore()] })
        expect((await searchBeatmap(1, "Artist - Title [Hard] [Extra]", "osu")).beatmap?.id).toBe(123456)
    })

    it("prefers an exact match over a stripped-decoration match earlier in the list", async () => {
        // the scorepost is about the TV Size version, but the plain full version ranks higher in best scores:
        // stripping the title's parentheses would match the full version first if the passes weren't split
        vi.mocked(osuApi.getUserBestScores).mockResolvedValue({
            error: false,
            data: [makeScore({ beatmap: embeddedBeatmap(111, "Hard") }), makeScore({ beatmap: embeddedBeatmap(222, "Hard"), beatmapset: { artist: "Artist", creator: "Mapper", title: "Title (TV Size)", ranked_date: null } })]
        })

        const result = await searchBeatmap(1, "Artist - Title (TV Size) [Hard]", "osu")

        // the exact TV Size match wins even though the full version would match with the decoration stripped
        expect(result.beatmap?.id).toBe(222)
    })

    it("matches a title with a parenthesized decoration that isn't part of the map name", async () => {
        vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: false, data: [makeScore()] })

        // "(sped up ver.)" is added by the poster, the official title is just "Title"
        const result = await searchBeatmap(1, "Artist - Title (sped up ver.) [Hard]", "osu")

        expect(result.beatmap?.id).toBe(123456)
    })

    it("matches when the poster omits a parenthesized part of the official map title", async () => {
        vi.mocked(osuApi.getUserBestScores).mockResolvedValue({
            error: false,
            data: [
                makeScore({
                    beatmap: embeddedBeatmap(321, "KEMOMIMI EDM SQUAD"),
                    beatmapset: { artist: "sabi", creator: "Nathan", title: "true DJ MAG top ranker's song Zenpen (katagiri Remix)", ranked_date: null }
                })
            ]
        })

        const result = await searchBeatmap(1, "sabi - true DJ MAG top ranker's song Zenpen [KEMOMIMI EDM SQUAD]", "osu")

        expect(result.beatmap?.id).toBe(321)
    })

    it("matches diacritics via folding and non-Latin titles via unicode metadata", async () => {
        // diacritic folding matches "Słodycze" against romanized "Slodycze" even without title_unicode
        vi.mocked(osuApi.getUserBestScores).mockResolvedValueOnce({
            error: false,
            data: [
                makeScore({
                    beatmap: embeddedBeatmap(501, "Bracia Raikownik"),
                    beatmapset: { artist: "Golec uOrkiestra", creator: "fartownik", title: "Slodycze", ranked_date: null }
                })
            ]
        })
        expect((await searchBeatmap(1, "Golec uOrkiestra - Słodycze [Bracia Raikownik]", "osu")).beatmap?.id).toBe(501)

        // non-Latin unicode artist and title (mixed romanized + unicode in both directions)
        const unicodeMap = makeScore({
            beatmap: embeddedBeatmap(502, "Death Dance"),
            beatmapset: { artist: "Akiyama Uni", artist_unicode: "秋山うに", creator: "Hollow Wings", title: "Odoru Mizushibuki", title_unicode: "踊る水飛沫", ranked_date: null }
        })
        vi.mocked(osuApi.getUserBestScores).mockResolvedValueOnce({ error: false, data: [unicodeMap] })
        expect((await searchBeatmap(1, "Akiyama Uni - 踊る水飛沫 [Death Dance]", "osu")).beatmap?.id).toBe(502)

        vi.mocked(osuApi.getUserBestScores).mockResolvedValueOnce({ error: false, data: [unicodeMap] })
        expect((await searchBeatmap(1, "秋山うに - Odoru Mizushibuki [Death Dance]", "osu")).beatmap?.id).toBe(502)
    })

    it("normalizes HTML entities and smart punctuation in beatmap titles", async () => {
        vi.mocked(osuApi.getUserBestScores).mockResolvedValue({
            error: false,
            data: [
                makeScore({
                    beatmap: embeddedBeatmap(601, "KEMOMIMI EDM SQUAD"),
                    beatmapset: { artist: "sabi & katagiri", creator: "Nathan", title: "true DJ MAG top ranker's song Zenpen", ranked_date: null }
                })
            ]
        })

        // smart apostrophe and HTML-escaped ampersand
        const result = await searchBeatmap(1, "sabi &amp; katagiri - true DJ MAG top ranker’s song Zenpen [KEMOMIMI EDM SQUAD]", "osu")

        expect(result.beatmap?.id).toBe(601)
    })

    it("skips best scores older than one week", async () => {
        const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()
        vi.mocked(osuApi.getUserBestScores).mockResolvedValue({
            error: false,
            data: [makeScore({ ended_at: eightDaysAgo, beatmap: embeddedBeatmap(111, "Old") }), makeScore({ beatmap: embeddedBeatmap(222, "Fresh") })]
        })

        // both scores' map strings match: "Artist - Title [Old]" and "Artist - Title [Fresh]" contain the partial title
        const result = await searchBeatmap(1, "Artist - Title", "osu")

        // the old score is filtered out, only the fresh one is fetched
        expect(osuApi.getBeatmap).toHaveBeenCalledTimes(1)
        expect(result.beatmap?.id).toBe(222)
    })

    it("tries the next score when getBeatmap fails for a match", async () => {
        vi.mocked(osuApi.getUserBestScores).mockResolvedValue({
            error: false,
            data: [makeScore({ beatmap: embeddedBeatmap(1, "A") }), makeScore({ beatmap: embeddedBeatmap(2, "B") })]
        })
        vi.mocked(osuApi.getBeatmap).mockImplementation(async (id: number) => (id === 1 ? { error: true } : { error: false, data: makeBeatmap({ id }) }))

        const result = await searchBeatmap(1, "Artist - Title", "osu")

        expect(result.beatmap?.id).toBe(2)
    })

    it("ignores scores without embedded beatmap data", async () => {
        vi.mocked(osuApi.getUserBestScores).mockResolvedValue({
            error: false,
            data: [makeScore({ beatmap: undefined, beatmapset: undefined })]
        })

        const result = await searchBeatmap(1, MATCHING_MAP, "osu")

        expect(result.beatmap).toBeNull()
        expect(osuApi.getBeatmap).not.toHaveBeenCalled()
    })

    it("falls back to recent scores when best scores have no match", async () => {
        vi.mocked(osuApi.getUserBestScores).mockResolvedValue({
            error: false,
            data: [makeScore({ beatmap: embeddedBeatmap(111, "Other") })]
        })
        vi.mocked(osuApi.getUserRecentScores).mockResolvedValue({ error: false, data: [makeScore()] })

        const result = await searchBeatmap(1, MATCHING_MAP, "osu")

        expect(osuApi.getUserRecentScores).toHaveBeenCalledWith(1, "osu", 50)
        expect(result.beatmap?.id).toBe(123456)
        // the matched score is the one from the recent scores fallback
        expect(result.matchedScore?.beatmap?.id).toBe(123456)
    })

    it("falls back to recent scores when the best scores request errors", async () => {
        vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: true })
        vi.mocked(osuApi.getUserRecentScores).mockResolvedValue({ error: false, data: [makeScore()] })

        const result = await searchBeatmap(1, MATCHING_MAP, "osu")

        expect(result.beatmap?.id).toBe(123456)
        // no best scores means no top play either
        expect(result.topPlay).toBeNull()
    })

    it("dedupes recent scores by beatmap id", async () => {
        vi.mocked(osuApi.getUserRecentScores).mockResolvedValue({
            error: false,
            data: [makeScore({ beatmap: embeddedBeatmap(111, "NoMatch") }), makeScore({ beatmap: embeddedBeatmap(111, "WouldMatch") }), makeScore({ beatmap: embeddedBeatmap(222, "Match") })]
        })

        const result = await searchBeatmap(1, "Artist - Title [Match]", "osu")

        // the duplicate id 111 is skipped entirely, so only id 222 is fetched
        expect(osuApi.getBeatmap).toHaveBeenCalledTimes(1)
        expect(result.beatmap?.id).toBe(222)
    })

    it("returns null when nothing matches in best or recent scores", async () => {
        vi.mocked(osuApi.getUserBestScores).mockResolvedValue({
            error: false,
            data: [makeScore({ beatmap: embeddedBeatmap(111, "Other") })]
        })
        vi.mocked(osuApi.getUserRecentScores).mockResolvedValue({
            error: false,
            data: [makeScore({ beatmap: embeddedBeatmap(222, "AlsoOther") })]
        })

        const result = await searchBeatmap(1, MATCHING_MAP, "osu")

        expect(result.beatmap).toBeNull()
        expect(result.matchedScore).toBeNull()
    })

    it("returns null when all requests error", async () => {
        vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: true })
        vi.mocked(osuApi.getUserRecentScores).mockResolvedValue({ error: true })
        vi.mocked(osuApi.searchBeatmapsets).mockResolvedValue({ error: true })

        const result = await searchBeatmap(1, MATCHING_MAP, "osu")

        expect(result.beatmap).toBeNull()
    })

    describe("osu!-wide beatmapset search fallback", () => {
        it("falls back to searchBeatmapsets when not found in best or recent plays, keeping matchedScore null", async () => {
            const topPlay = makeScore({ beatmap: embeddedBeatmap(999, "Other"), pp: 1200 })
            vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: false, data: [topPlay] })
            vi.mocked(osuApi.searchBeatmapsets).mockResolvedValue({
                error: false,
                data: { beatmapsets: [makeSearchSet()] }
            })

            const result = await searchBeatmap(1, MATCHING_MAP, "osu")

            expect(osuApi.searchBeatmapsets).toHaveBeenCalledWith("Artist Title Hard", "osu")
            expect(result.beatmap?.id).toBe(123456)
            expect(result.matchedScore).toBeNull()
            expect(result.topPlay).toBe(topPlay)
        })

        it("sanitizes search query operators and HTML entities", async () => {
            vi.mocked(osuApi.searchBeatmapsets).mockResolvedValue({
                error: false,
                data: {
                    beatmapsets: [
                        makeSearchSet({
                            artist: "Mitsukiyo & Co",
                            title: "Gregorius | Symphony",
                            beatmaps: [embeddedBeatmap(777, "Tempestuous Danza")]
                        })
                    ]
                }
            })

            const result = await searchBeatmap(1, "Mitsukiyo &amp; Co - Gregorius | Symphony [Tempestuous Danza]", "osu")

            expect(osuApi.searchBeatmapsets).toHaveBeenCalledWith("Mitsukiyo & Co Gregorius Symphony Tempestuous Danza", "osu")
            expect(result.beatmap?.id).toBe(777)
        })

        it("disambiguates multiple matching beatmapsets using the mapper credit (including collabs)", async () => {
            vi.mocked(osuApi.searchBeatmapsets).mockResolvedValue({
                error: false,
                data: {
                    beatmapsets: [makeSearchSet({ creator: "OtherMapper", beatmaps: [embeddedBeatmap(111, "Extra")] }), makeSearchSet({ creator: "fartownik", beatmaps: [embeddedBeatmap(222, "Extra")] })]
                }
            })

            const result = await searchBeatmap(1, "Artist - Title [Extra]", "osu", "fartownik & nhlx")

            expect(osuApi.searchBeatmapsets).toHaveBeenCalledWith("Artist Title Extra fartownik & nhlx", "osu")
            expect(result.beatmap?.id).toBe(222)
        })

        it("retries without mapper when the mapper-scoped search finds no match, and accepts a non-mapper fallback", async () => {
            vi.mocked(osuApi.searchBeatmapsets)
                .mockResolvedValueOnce({ error: false, data: { beatmapsets: [] } })
                .mockResolvedValueOnce({
                    error: false,
                    data: { beatmapsets: [makeSearchSet({ creator: "RenamedMapper", beatmaps: [embeddedBeatmap(333, "Hard")] })] }
                })

            const result = await searchBeatmap(1, MATCHING_MAP, "osu", "OldMapperName")

            expect(osuApi.searchBeatmapsets).toHaveBeenNthCalledWith(1, "Artist Title Hard OldMapperName", "osu")
            expect(osuApi.searchBeatmapsets).toHaveBeenNthCalledWith(2, "Artist Title Hard", "osu")
            expect(result.beatmap?.id).toBe(333)
        })

        it("filters multi-mode beatmapsets by mode and prefers native mode over converts", async () => {
            // first set only has an osu!std convert, second set has a native taiko diff
            vi.mocked(osuApi.searchBeatmapsets).mockResolvedValue({
                error: false,
                data: {
                    beatmapsets: [makeSearchSet({ beatmaps: [embeddedBeatmap(111, "Hard", "osu"), embeddedBeatmap(112, "Hard", "mania")] }), makeSearchSet({ beatmaps: [embeddedBeatmap(222, "Hard", "taiko")] })]
                }
            })

            const nativeResult = await searchBeatmap(1, MATCHING_MAP, "taiko")
            expect(nativeResult.beatmap?.id).toBe(222)

            // when no native taiko diff exists, falls back to the osu!std convert (ignoring mania)
            vi.mocked(osuApi.searchBeatmapsets).mockResolvedValueOnce({
                error: false,
                data: {
                    beatmapsets: [makeSearchSet({ beatmaps: [embeddedBeatmap(112, "Hard", "mania"), embeddedBeatmap(111, "Hard", "osu")] })]
                }
            })

            const convertResult = await searchBeatmap(1, MATCHING_MAP, "taiko")
            expect(convertResult.beatmap?.id).toBe(111)
        })
    })
})

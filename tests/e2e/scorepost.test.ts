import { describe, it, expect, vi, beforeEach } from "vitest"
import { processScorepost } from "../../src/core/scorepost/process_scorepost"
import { buildComment, type CommentData } from "../../src/core/scorepost/rtjson"
import * as osuApi from "../../src/core/requests/osu_api"
import * as osuTools from "../../src/core/requests/osu_tools"
import * as beatmapSearch from "../../src/core/scorepost/beatmap_search"
import { submitScoreRender } from "../../src/core/replay_video/process_replay_video"
import { reddit } from "@devvit/web/server"
import { redis } from "@devvit/redis"
import type { BeatmapExtended, Score, User, Gamemode } from "../../src/core/requests/osu_api"

// Mock all external dependencies
vi.mock("../../src/core/requests/osu_api")
vi.mock("../../src/core/requests/osu_tools")
vi.mock("../../src/core/scorepost/beatmap_search")
vi.mock("../../src/core/replay_video/process_replay_video", () => ({ submitScoreRender: vi.fn() }))
vi.mock("@devvit/redis")
vi.mock("@devvit/web/server", async importOriginal => {
    const actual = await importOriginal<typeof import("@devvit/web/server")>()
    return {
        ...actual,
        reddit: {
            submitComment: vi.fn().mockResolvedValue({
                distinguish: vi.fn().mockResolvedValue(undefined)
            }),
            getAppUser: vi.fn().mockResolvedValue({ id: "t2_app", username: "osu-bot" }),
            getComments: vi.fn().mockReturnValue({ all: vi.fn().mockResolvedValue([]) })
        }
    }
})

// Helper to create mock objects
function makeBeatmap(overrides: Partial<BeatmapExtended> = {}): BeatmapExtended {
    return {
        id: 123456,
        beatmapset_id: 789,
        mode: "osu",
        total_length: 240,
        max_combo: 500,
        user_id: 1,
        difficulty_rating: 5.5,
        ar: 9,
        cs: 4,
        accuracy: 8,
        drain: 6,
        bpm: 180,
        version: "Hard",
        status: "Ranked",
        playcount: 1000,
        beatmapset: {
            artist: "Test Artist",
            title: "Test Song",
            creator: "Test Mapper",
            ranked_date: "2023-01-01T00:00:00Z"
        },
        owners: [{ id: 1, username: "Test Mapper" }],
        ...overrides
    } as BeatmapExtended
}

function makeUser(overrides: Partial<User> = {}): User {
    return {
        id: 123,
        username: "TestPlayer",
        country_code: "US",
        statistics: {
            global_rank: 100,
            country_rank: 50,
            pp: 5000,
            accuracy: 0.985,
            play_count: 2000
        },
        ...overrides
    } as User
}

function makeScore(overrides: Partial<Score> = {}): Score {
    return {
        id: 456,
        legacy_score_id: null,
        has_replay: true,
        user_id: 1,
        username: "TestPlayer",
        accuracy: 0.985,
        mods: [],
        max_combo: 500,
        pp: 400,
        ended_at: new Date().toISOString(),
        statistics: { miss: 0 },
        total_score: 1000000,
        is_stable: false,
        beatmap: undefined,
        beatmapset: undefined,
        ...overrides
    }
}

function makeCommentData(overrides: Partial<CommentData> = {}): CommentData {
    return {
        beatmap: null,
        player: null,
        mode: "osu",
        mods: [],
        nomodMods: [],
        acc: null,
        guestMapper: null,
        topScore: null,
        playerTopScore: null,
        maxCombo: null,
        moddedDifficulty: null,
        ppAccuracies: [],
        nomodPp: [],
        moddedPp: [],
        ...overrides
    }
}

function makePost(title: string) {
    return { id: "t3_test", title, subreddit: { name: "osugame" } } as any
}

// Helper to extract text from RTJSON
function extractText(doc: any): string {
    if (!doc) return ""

    // If doc is the full RTJSON object, get the document array
    const document = doc.document || doc
    if (!Array.isArray(document)) return ""

    let text = ""
    for (const node of document) {
        // RTJSON uses 't' for text
        if (node?.t && typeof node.t === "string") {
            text += node.t
        }

        // Also check for 'insert' (used in some RTJSON versions)
        if (node?.insert && typeof node.insert === "string") {
            text += node.insert
        }

        // Handle content arrays - this is the main structure
        if (node?.c && Array.isArray(node.c)) {
            // For tables, the 'c' property contains rows (arrays of cells)
            // Each cell has its own 'c' property with content
            // We need to handle both cases
            for (const child of node.c) {
                if (Array.isArray(child)) {
                    // This is a table row - process each cell
                    for (const cell of child) {
                        if (cell?.c && Array.isArray(cell.c)) {
                            text += extractText(cell.c)
                        } else if (typeof cell?.t === "string") {
                            text += cell.t
                        }
                    }
                } else {
                    // Regular nested element
                    if (child?.t && typeof child.t === "string") {
                        text += child.t
                    }
                    if (child?.insert && typeof child.insert === "string") {
                        text += child.insert
                    }
                    if (child?.c && Array.isArray(child.c)) {
                        text += extractText(child.c)
                    }
                }
            }
        }

        // Document array
        if (node?.document && Array.isArray(node.document)) {
            text += extractText(node.document)
        }

        // Also check for 'content' (might be used in some versions)
        if (node?.content && Array.isArray(node.content)) {
            text += extractText(node.content)
        }

        // For table headers (h), recursively extract text from header cells
        if (node?.h && Array.isArray(node.h)) {
            for (const header of node.h) {
                if (header?.c && Array.isArray(header.c)) {
                    text += extractText(header.c)
                }
            }
        }
    }
    return text
}

describe("E2E: Scorepost Processing", () => {
    beforeEach(() => {
        vi.clearAllMocks()
        // default mock: all getPerformance calls succeed with a generic response
        vi.mocked(osuTools.getPerformance).mockResolvedValue({
            error: false,
            data: {
                performance: 400,
                difficulty: {
                    starRating: 6,
                    approachRate: 9,
                    overallDifficulty: 8,
                    circleSize: 4,
                    drainRate: 6,
                    maxCombo: 1000,
                    bpm: 180,
                    length: 240,
                    drainLength: 240,
                    attributes: {}
                },
                score: {
                    rulesetId: 0,
                    beatmapId: 123456,
                    beatmapName: "Test",
                    accuracy: 100,
                    combo: 1000,
                    statistics: {}
                },
                performanceAttributes: {
                    total: 400,
                    aim: 200,
                    speed: 100,
                    accuracyPp: 100,
                    flashlight: 0,
                    effectiveMissCount: 0,
                    extra: {}
                }
            }
        })
    })

    describe("Full Pipeline", () => {
        it("processes standard NM scorepost", async () => {
            const post = makePost("mrekk | xi - Blue Zenith [Hard] 99.5%")

            vi.mocked(osuApi.lookupUser).mockResolvedValue({ error: false, data: makeUser({ username: "mrekk" }) })
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({ beatmap: makeBeatmap(), matchedScore: null, topPlay: null })
            vi.mocked(osuApi.getBeatmapScores).mockResolvedValue({ error: false, data: { scores: [] } })
            vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: false, data: [] })

            await processScorepost(post)

            expect(osuApi.lookupUser).toHaveBeenCalledWith("mrekk", "osu")
            expect(beatmapSearch.searchBeatmap).toHaveBeenCalled()
        })

        it("strips parenthesized annotations from the player name", async () => {
            const post = makePost("4k110sh1 (lolol233) | mafumafu - Yuugure Semi Nikki [0108] +DT 97.54% FC")

            vi.mocked(osuApi.lookupUser).mockResolvedValue({ error: false, data: makeUser({ username: "4k110sh1" }) })
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({ beatmap: makeBeatmap(), matchedScore: null, topPlay: null })
            vi.mocked(osuApi.getBeatmapScores).mockResolvedValue({ error: false, data: { scores: [] } })
            vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: false, data: [] })

            await processScorepost(post)

            expect(osuApi.lookupUser).toHaveBeenCalledWith("4k110sh1", "osu")
            expect(beatmapSearch.searchBeatmap).toHaveBeenCalled()
        })

        it("extracts and passes the mapper credit from the title tail to searchBeatmap", async () => {
            const post = makePost("mrekk | Golec uOrkiestra - Słodycze [Bracia Raikownik] (fartownik & nhlx, 11.11*) +HDDT 95.61%")

            vi.mocked(osuApi.lookupUser).mockResolvedValue({ error: false, data: makeUser() })
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({ beatmap: makeBeatmap(), matchedScore: null, topPlay: null })
            vi.mocked(osuApi.getBeatmapScores).mockResolvedValue({ error: false, data: { scores: [] } })

            await processScorepost(post)

            expect(beatmapSearch.searchBeatmap).toHaveBeenCalledWith(expect.any(Number), "Golec uOrkiestra - Słodycze [Bracia Raikownik]", "osu", "fartownik & nhlx")
        })

        it("processes scorepost with mods", async () => {
            const post = makePost("Player | Artist - Song [Insane] +HDDT 98.5% FC")

            vi.mocked(osuApi.lookupUser).mockResolvedValue({ error: false, data: makeUser() })
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({ beatmap: makeBeatmap(), matchedScore: null, topPlay: null })
            vi.mocked(osuApi.getBeatmapScores).mockResolvedValue({ error: false, data: { scores: [] } })
            vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: false, data: [] })
            vi.mocked(osuTools.getPerformance).mockResolvedValue({
                error: false,
                data: {
                    performance: 488.06,
                    difficulty: {
                        starRating: 7.25,
                        approachRate: 9.6,
                        overallDifficulty: 8.8,
                        circleSize: 5.2,
                        drainRate: 5.7,
                        maxCombo: 2153,
                        bpm: 270,
                        length: 161,
                        drainLength: 161,
                        attributes: {}
                    },
                    score: {
                        rulesetId: 0,
                        beatmapId: 123456,
                        beatmapName: "Test",
                        accuracy: 98.5,
                        combo: 2153,
                        statistics: {}
                    },
                    performanceAttributes: {
                        total: 488.06,
                        aim: 205.9,
                        speed: 152.8,
                        accuracyPp: 121.3,
                        flashlight: 0,
                        effectiveMissCount: 0,
                        extra: {}
                    }
                }
            })

            await processScorepost(post)

            expect(osuTools.getPerformance).toHaveBeenCalled()
        })

        it("gets max combo from the difficulty data of the NoMod performance requests when the beatmap has none", async () => {
            const post = makePost("Player | Artist - Song [Hard] 99%")

            vi.mocked(osuApi.lookupUser).mockResolvedValue({ error: false, data: makeUser() })
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({ beatmap: makeBeatmap({ max_combo: undefined }), matchedScore: null, topPlay: null })
            vi.mocked(osuApi.getBeatmapScores).mockResolvedValue({ error: false, data: { scores: [] } })
            vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: false, data: [] })

            // the default getPerformance mock (set in beforeEach) returns difficulty.maxCombo 1000
            await processScorepost(post)

            const submitted = vi.mocked(reddit.submitComment).mock.calls[0]?.[0]
            expect(submitted).toBeDefined()
            const text = extractText(JSON.parse((submitted as any).richtext.build()))
            // max combo is formatted with a thousands separator (sep()) in the subheader
            expect(text).toContain("1,000x max combo")
        })
    })

    describe("Error Handling", () => {
        it("returns early when no player match", async () => {
            const post = makePost("Invalid Title Without Pipe")

            await processScorepost(post)

            expect(osuApi.lookupUser).not.toHaveBeenCalled()
            expect(beatmapSearch.searchBeatmap).not.toHaveBeenCalled()
        })

        it("returns early when no beatmap match", async () => {
            // note: in practice the player gate fires first here.
            // beatmapRegex's lazy backtracking matches almost any title that passes playerRegex, so this covers the title-format gate rather than a beatmap-specific one
            const post = makePost("Player | Invalid[Title")

            await processScorepost(post)

            expect(osuApi.lookupUser).not.toHaveBeenCalled()
        })

        it("handles player not found", async () => {
            const post = makePost("Nobody | Artist - Song [Hard] 99%")

            vi.mocked(osuApi.lookupUser).mockResolvedValue({ error: true })

            await processScorepost(post)

            expect(beatmapSearch.searchBeatmap).not.toHaveBeenCalled()
        })

        it("posts a player-only comment when the beatmap isn't found", async () => {
            const post = makePost("Player | Artist - Song [Hard] 99%")

            vi.mocked(osuApi.lookupUser).mockResolvedValue({ error: false, data: makeUser({ username: "mrekk" }) })
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({ beatmap: null, matchedScore: null, topPlay: null })

            await processScorepost(post)

            // no beatmap means no leaderboard/difficulty data to fetch
            expect(osuApi.getBeatmapScores).not.toHaveBeenCalled()
            const submitted = vi.mocked(reddit.submitComment).mock.calls[0]?.[0]
            expect(submitted).toBeDefined()
            // CommentSubmissionOptions is a text|richtext union; the bot always submits richtext
            const text = extractText(JSON.parse((submitted as any).richtext.build()))
            expect(text).toContain("mrekk")
            expect(text).not.toContain("Song [Hard]")
        })
    })

    describe("Gamemodes", () => {
        const modes: [string, Gamemode][] = [
            ["(osu!)", "osu"],
            ["(taiko)", "taiko"],
            ["(catch)", "fruits"],
            ["(mania)", "mania"]
        ]

        modes.forEach(([titleSuffix, mode]) => {
            it(`detects and processes ${mode} mode`, async () => {
                const post = makePost(`Player | Artist - Song [Hard] ${titleSuffix} 99%`)

                vi.mocked(osuApi.lookupUser).mockResolvedValue({ error: false, data: makeUser() })
                vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({ beatmap: makeBeatmap(), matchedScore: null, topPlay: null })
                vi.mocked(osuApi.getBeatmapScores).mockResolvedValue({ error: false, data: { scores: [] } })
                vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: false, data: [] })

                await processScorepost(post)

                expect(beatmapSearch.searchBeatmap).toHaveBeenCalledWith(expect.any(Number), expect.any(String), mode, null)
            })
        })
    })

    describe("Comment Building", () => {
        it("builds comment with all components", () => {
            const data = makeCommentData({
                beatmap: makeBeatmap({
                    version: "FOUR DIMENSIONS",
                    difficulty_rating: 7.5,
                    beatmapset: {
                        artist: "xi",
                        title: "Blue Zenith",
                        creator: "MapperName",
                        ranked_date: "2023-01-01T00:00:00Z"
                    }
                }),
                player: makeUser({
                    username: "mrekk",
                    country_code: "FI",
                    statistics: {
                        global_rank: 1,
                        country_rank: 1,
                        pp: 18000,
                        accuracy: 0.992,
                        play_count: 5000
                    }
                }),
                mode: "osu",
                acc: 99.83
            })

            const comment = buildComment(data)

            expect(comment).not.toBeNull()
            const json = JSON.parse(comment!.build())
            expect(Array.isArray(json.document)).toBe(true)

            const text = extractText(json)

            // Map header
            expect(text).toContain("xi - Blue Zenith [FOUR DIMENSIONS]")
            expect(text).toContain("MapperName")
            expect(text).toContain("osu!standard")

            // Player table
            expect(text).toContain("mrekk")
            expect(text).toContain("FI")

            // Footer
            expect(text).toContain("Source")
            expect(text).toContain("Developer")
        })

        it("handles missing beatmapset gracefully", () => {
            const beatmap = makeBeatmap()
            beatmap.beatmapset = null as any

            const data = makeCommentData({ beatmap, player: makeUser() })

            const comment = buildComment(data)
            const text = extractText(JSON.parse(comment!.build()))

            expect(text).toContain("Unknown - Unknown")
        })

        it("handles unranked player", () => {
            const data = makeCommentData({
                beatmap: makeBeatmap({
                    beatmapset: {
                        artist: "Artist",
                        title: "Song",
                        creator: "Mapper"
                    }
                }),
                player: {
                    id: 999,
                    username: "UnrankedPlayer",
                    country_code: "US",
                    statistics: {
                        pp: 0,
                        accuracy: 0,
                        play_count: 0
                    }
                } as User
            })

            const comment = buildComment(data)
            const text = extractText(JSON.parse(comment!.build()))

            expect(text).toContain("Unranked")
            expect(text).not.toContain("#0")
        })

        it("handles guest mapper", () => {
            const data = makeCommentData({
                beatmap: makeBeatmap({
                    owners: [
                        { id: 1, username: "Original" },
                        { id: 2, username: "Guest" }
                    ]
                }),
                player: makeUser(),
                guestMapper: { id: 2, username: "Guest" }
            })

            const comment = buildComment(data)
            const text = extractText(JSON.parse(comment!.build()))

            expect(text).toContain("GD by")
            expect(text).toContain("Guest")
        })
    })

    describe("Accuracy Parsing", () => {
        const setupHappyMocks = () => {
            vi.mocked(osuApi.lookupUser).mockResolvedValue({ error: false, data: makeUser() })
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({ beatmap: makeBeatmap(), matchedScore: null, topPlay: null })
            vi.mocked(osuApi.getBeatmapScores).mockResolvedValue({ error: false, data: { scores: [] } })
            vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: false, data: [] })
        }

        /** accuracies getPerformance was called with (4th argument, always passed by processScorepost) */
        const requestedAccuracies = () => vi.mocked(osuTools.getPerformance).mock.calls.map(c => c[3] as number)

        it("ignores the percentage in a map name and keeps the real accuracy", async () => {
            // real ranked map: https://osu.ppy.sh/beatmapsets/25589 (Hikaru Genji - Yuuki 100%).
            const post = makePost("Player | Hikaru Genji - Yuuki 100% [AHard] +HDDT 98.5% FC")
            setupHappyMocks()

            await processScorepost(post)

            // once per accuracy for NoMod and once for the modded row
            expect([...new Set(requestedAccuracies())].sort((a, b) => a - b)).toEqual([95, 98, 98.5, 99, 100])
        })

        it("drops an out-of-range accuracy value", async () => {
            const post = makePost("Player | Artist - Title [Diff] +HDDT 300% FC")
            setupHappyMocks()

            await expect(processScorepost(post)).resolves.toBeUndefined()

            // once per accuracy for NoMod and once for the modded row
            expect([...new Set(requestedAccuracies())].sort((a, b) => a - b)).toEqual([95, 98, 99, 100])
        })

        it("keeps the score accuracy over a later commentary percentage", async () => {
            const post = makePost("Player | Artist - Title [Diff] +HDDT 98.5% FC | gave it 110%")
            setupHappyMocks()

            await processScorepost(post)

            expect(requestedAccuracies()).toContain(98.5)
            expect(requestedAccuracies()).not.toContain(110)
        })
    })

    describe("Stable Score PP", () => {
        const setupHappyMocks = () => {
            vi.mocked(osuApi.lookupUser).mockResolvedValue({ error: false, data: makeUser() })
            vi.mocked(osuApi.getBeatmapScores).mockResolvedValue({ error: false, data: { scores: [] } })
            vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: false, data: [] })
        }

        it("computes and labels the play's row with CL, and passes the legacy total score only on the play's own cell", async () => {
            const post = makePost("Player | Artist - Song [Hard] +HDDT 98.5% FC")
            setupHappyMocks()
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({
                beatmap: makeBeatmap(),
                matchedScore: makeScore({ mods: [{ acronym: "HD" }, { acronym: "DT" }], is_stable: true, total_score: 11595243, statistics: { miss: 3 } }),
                topPlay: null
            })

            await processScorepost(post)

            const calls = vi.mocked(osuTools.getPerformance).mock.calls
            // 5 nomod calls + 5 modded calls, both computed with CL (stable algorithms) for stable plays
            expect(calls).toHaveLength(10)
            const nomodCalls = calls.filter(c => c[1].length === 1)
            const moddedCalls = calls.filter(c => c[1].length === 3)
            expect(nomodCalls).toHaveLength(5)
            expect(moddedCalls).toHaveLength(5)
            for (const call of calls) expect(call[1].map(m => m.acronym)).toContain("CL")
            // the play's combo, statistics and stable total score only go to its own cell: the play's row at the scorepost's accuracy
            const scoreCells = calls.filter(c => c[4] !== undefined)
            expect(scoreCells).toHaveLength(1)
            expect(scoreCells[0]![1].map(m => m.acronym).sort()).toEqual(["CL", "DT", "HD"])
            expect(scoreCells[0]![3]).toBe(98.5)
            expect(scoreCells[0]![4]).toEqual({ combo: 500, statistics: { miss: 3 }, legacyTotalScore: 11595243 })
            // both row labels show the CL mod
            const text = extractText(JSON.parse((vi.mocked(reddit.submitComment).mock.calls[0]![0] as any).richtext.build()))
            expect(text).toContain("+HDDTCL")
            expect(text).toContain("+CL")
            expect(text).not.toContain("NoMod")
        })

        it("ignores CL in the matched play's mods when checking it's the posted play", async () => {
            const post = makePost("Player | Artist - Song [Hard] +HDDT 98.5% FC")
            setupHappyMocks()
            // sameMods ignores CL on both sides, so a CL in the matched play's mods doesn't break the match
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({
                beatmap: makeBeatmap(),
                matchedScore: makeScore({ mods: [{ acronym: "HD" }, { acronym: "DT" }, { acronym: "CL" }], is_stable: true, total_score: 11595243 }),
                topPlay: null
            })

            await processScorepost(post)

            const calls = vi.mocked(osuTools.getPerformance).mock.calls
            const scoreCells = calls.filter(c => c[4] !== undefined)
            expect(scoreCells).toHaveLength(1)
            expect(scoreCells[0]![3]).toBe(98.5)
            expect(scoreCells[0]![4]).toEqual({ combo: 500, statistics: { miss: 0 }, legacyTotalScore: 11595243 })
        })

        it("doesn't inject CL or legacy score for lazer plays (solo_score)", async () => {
            const post = makePost("Player | Artist - Song [Hard] +HDDT 98.5% FC")
            setupHappyMocks()
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({
                beatmap: makeBeatmap(),
                matchedScore: makeScore({ mods: [{ acronym: "HD" }, { acronym: "DT" }] }),
                topPlay: null
            })

            await processScorepost(post)

            const calls = vi.mocked(osuTools.getPerformance).mock.calls
            // no CL and no legacy score for lazer plays, but the play's own cell still carries its actual combo
            for (const call of calls) {
                expect(call[1].map(m => m.acronym)).not.toContain("CL")
            }
            const scoreCells = calls.filter(c => c[4] !== undefined)
            expect(scoreCells).toHaveLength(1)
            expect(scoreCells[0]![4]).toEqual({ combo: 500, statistics: { miss: 0 } })
        })

        it("passes the title's CL through, but no legacy score, for lazer plays (solo_score)", async () => {
            const post = makePost("Player | Artist - Song [Hard] +HDDTCL 98.5% FC")
            setupHappyMocks()
            // lazer score: the API's mods never carry CL (no stable bitset bit), so the match relies on sameMods ignoring it
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({
                beatmap: makeBeatmap(),
                matchedScore: makeScore({ mods: [{ acronym: "HD" }, { acronym: "DT" }] }),
                topPlay: null
            })

            await processScorepost(post)

            const calls = vi.mocked(osuTools.getPerformance).mock.calls
            // the modded row is computed with the title's CL (the play really used classic scoring), the nomod row without it
            const moddedCalls = calls.filter(c => c[1].length === 3)
            const nomodCalls = calls.filter(c => c[1].length === 0)
            expect(moddedCalls).toHaveLength(5)
            expect(nomodCalls).toHaveLength(5)
            for (const call of moddedCalls) expect(call[1].map(m => m.acronym).sort()).toEqual(["CL", "DT", "HD"])
            // the play's own cell carries its actual combo and statistics, but no legacy score
            const scoreCells = calls.filter(c => c[4] !== undefined)
            expect(scoreCells).toHaveLength(1)
            expect(scoreCells[0]![4]).toEqual({ combo: 500, statistics: { miss: 0 } })
            // the modded row label keeps the title's CL, the nomod row stays NoMod
            const text = extractText(JSON.parse((vi.mocked(reddit.submitComment).mock.calls[0]![0] as any).richtext.build()))
            expect(text).toContain("+HDDTCL")
            expect(text).toContain("NoMod")
        })

        it("doesn't pass legacy data when the matched play has different mods than the title", async () => {
            const post = makePost("Player | Artist - Song [Hard] +HDDT 98.5% FC")
            setupHappyMocks()
            // the matched play is HD while the title says HDDT: it's not the posted play, so no stable-score handling
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({
                beatmap: makeBeatmap(),
                matchedScore: makeScore({ mods: [{ acronym: "HD" }], is_stable: true, total_score: 11595243 }),
                topPlay: null
            })

            await processScorepost(post)

            const calls = vi.mocked(osuTools.getPerformance).mock.calls
            for (const call of calls) {
                expect(call[1].map(m => m.acronym)).not.toContain("CL")
                expect(call[4]).toBeUndefined()
            }
        })

        it("labels the NoMod row +CL and computes it with CL when the stable play is nomod", async () => {
            const post = makePost("Player | Artist - Song [Hard] 98.5% FC")
            setupHappyMocks()
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({
                beatmap: makeBeatmap(),
                matchedScore: makeScore({ is_stable: true, total_score: 11595243 }),
                topPlay: null
            })

            await processScorepost(post)

            const calls = vi.mocked(osuTools.getPerformance).mock.calls
            // no mods in the title: the play's row IS the nomod row, computed with CL (5 calls)
            expect(calls).toHaveLength(5)
            for (const call of calls) expect(call[1]).toEqual([{ acronym: "CL" }])
            // the play's combo, statistics and stable total score only go to its own cell
            const scoreCells = calls.filter(c => c[4] !== undefined)
            expect(scoreCells).toHaveLength(1)
            expect(scoreCells[0]![3]).toBe(98.5)
            expect(scoreCells[0]![4]).toEqual({ combo: 500, statistics: { miss: 0 }, legacyTotalScore: 11595243 })
            // the row label shows the CL mod instead of "NoMod"
            const text = extractText(JSON.parse((vi.mocked(reddit.submitComment).mock.calls[0]![0] as any).richtext.build()))
            expect(text).toContain("+CL")
            expect(text).not.toContain("NoMod")
        })
    })

    describe("Real-World Examples", () => {
        it("processes mrekk HDDT scorepost", async () => {
            const post = makePost("mrekk | xi - Blue Zenith [FOUR DIMENSIONS] +HDDT 98.56% 1423x/1634x 1xMiss")

            vi.mocked(osuApi.lookupUser).mockResolvedValue({ error: false, data: makeUser({ username: "mrekk" }) })
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({ beatmap: makeBeatmap(), matchedScore: null, topPlay: null })
            vi.mocked(osuApi.getBeatmapScores).mockResolvedValue({ error: false, data: { scores: [] } })
            vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: false, data: [] })

            await processScorepost(post)

            expect(osuApi.lookupUser).toHaveBeenCalledWith("mrekk", "osu")
        })

        it("processes WhiteCat HDHR scorepost", async () => {
            const post = makePost("WhiteCat | Chino(CV.Minase Inori) - Shinsaku no Shiawase wa Kochira! [Happy~!] +HDHR 99.82% FC")

            vi.mocked(osuApi.lookupUser).mockResolvedValue({ error: false, data: makeUser({ username: "WhiteCat" }) })
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({ beatmap: makeBeatmap(), matchedScore: null, topPlay: null })
            vi.mocked(osuApi.getBeatmapScores).mockResolvedValue({ error: false, data: { scores: [] } })
            vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: false, data: [] })

            await processScorepost(post)

            expect(beatmapSearch.searchBeatmap).toHaveBeenCalled()
        })
    })

    describe("Duplicate Comment Guard", () => {
        const setupHappyMocks = () => {
            vi.mocked(osuApi.lookupUser).mockResolvedValue({ error: false, data: makeUser() })
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({ beatmap: makeBeatmap(), matchedScore: null, topPlay: null })
            vi.mocked(osuApi.getBeatmapScores).mockResolvedValue({ error: false, data: { scores: [] } })
            vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: false, data: [] })
        }

        it("skips processing when the bot's comment already exists on the post", async () => {
            const post = makePost("Player | Artist - Song [Hard] +HDDT 98.5% FC")

            vi.mocked(reddit.getComments).mockReturnValueOnce({
                all: vi.fn().mockResolvedValue([{ authorId: "t2_app", distinguish: vi.fn() }])
            } as any)

            await processScorepost(post)

            expect(osuApi.lookupUser).not.toHaveBeenCalled()
            expect(reddit.submitComment).not.toHaveBeenCalled()
        })

        it("adopts the comment a failed attempt created instead of retrying", async () => {
            const post = makePost("Player | Artist - Song [Hard] +HDDT 98.5% FC")
            setupHappyMocks()

            vi.mocked(reddit.submitComment).mockRejectedValueOnce(new Error("timeout"))
            const distinguish = vi.fn().mockResolvedValue(undefined)
            // first call: the top-of-function check finds nothing; second call (after the failed attempt): the comment the failed attempt created is there
            vi.mocked(reddit.getComments)
                .mockReturnValueOnce({ all: vi.fn().mockResolvedValue([]) } as any)
                .mockReturnValueOnce({ all: vi.fn().mockResolvedValue([{ authorId: "t2_app", distinguish }]) } as any)

            await processScorepost(post)

            expect(reddit.submitComment).toHaveBeenCalledTimes(1)
            expect(distinguish).toHaveBeenCalledWith(true)
        })
    })

    describe("Comment RTJSON Storage", () => {
        it("stores the posted comment's RTJSON under the key processVideoLinks reads, with a TTL", async () => {
            const post = makePost("Player | Artist - Song [Hard] +HDDT 98.5% FC")

            vi.mocked(osuApi.lookupUser).mockResolvedValue({ error: false, data: makeUser() })
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({ beatmap: makeBeatmap(), matchedScore: null, topPlay: null })
            vi.mocked(osuApi.getBeatmapScores).mockResolvedValue({ error: false, data: { scores: [] } })
            vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: false, data: [] })

            await processScorepost(post)

            const submitted = vi.mocked(reddit.submitComment).mock.calls[0]?.[0] as any
            expect(submitted).toBeDefined()
            // the stored RTJSON is exactly the comment that was posted, so video links can be spliced into it later
            expect(vi.mocked(redis.set)).toHaveBeenCalledWith("comment:rtjson:t3_test", submitted.richtext.build(), expect.objectContaining({ expiration: expect.any(Date) }))
        })
    })

    describe("Replay Rendering", () => {
        const setupHappyMocks = () => {
            vi.mocked(osuApi.lookupUser).mockResolvedValue({ error: false, data: makeUser() })
            vi.mocked(osuApi.getBeatmapScores).mockResolvedValue({ error: false, data: { scores: [] } })
            vi.mocked(osuApi.getUserBestScores).mockResolvedValue({ error: false, data: [] })
        }

        it("submits the matched play's replay for rendering once the comment is posted", async () => {
            const post = makePost("Player | Artist - Song [Hard] +HDDT 98.5% FC")
            setupHappyMocks()
            const play = makeScore({ mods: [{ acronym: "HD" }, { acronym: "DT" }] })
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({ beatmap: makeBeatmap(), matchedScore: play, topPlay: null })

            await processScorepost(post)

            expect(submitScoreRender).toHaveBeenCalledTimes(1)
            expect(submitScoreRender).toHaveBeenCalledWith("t3_test", play, "osu")
            // the render is submitted only after the comment was posted
            expect(vi.mocked(reddit.submitComment).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(submitScoreRender).mock.invocationCallOrder[0]!)
        })

        it.each([
            ["no matched score", null],
            ["a matched play with different mods than the title", makeScore({ mods: [{ acronym: "HR" }] })]
        ] as [string, Score | null][])("doesn't submit a render when there's %s", async (_name, matchedScore) => {
            const post = makePost("Player | Artist - Song [Hard] +HDDT 98.5% FC")
            setupHappyMocks()
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({ beatmap: makeBeatmap(), matchedScore, topPlay: null })

            await processScorepost(post)

            expect(submitScoreRender).not.toHaveBeenCalled()
        })

        it("still completes the post when the render submission throws (the comment is already posted)", async () => {
            const post = makePost("Player | Artist - Song [Hard] +HDDT 98.5% FC")
            setupHappyMocks()
            vi.mocked(beatmapSearch.searchBeatmap).mockResolvedValue({
                beatmap: makeBeatmap(),
                matchedScore: makeScore({ mods: [{ acronym: "HD" }, { acronym: "DT" }] }),
                topPlay: null
            })
            vi.mocked(submitScoreRender).mockRejectedValueOnce(new Error("redis hiccup"))

            await expect(processScorepost(post)).resolves.toBeUndefined()

            // the comment was still posted and pinned
            expect(reddit.submitComment).toHaveBeenCalledTimes(1)
        })
    })
})

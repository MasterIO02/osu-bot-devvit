import { deburr, unescape } from "es-toolkit"
import { getUserBestScores, getUserRecentScores, getBeatmap, searchBeatmapsets, type Score, type BeatmapExtended, type Beatmapset, type BeatmapsetSearchItem, type Gamemode } from "../requests/osu_api"
import { parensRegex } from "./consts"

export interface SearchResult {
    /** the scorepost's beatmap, if it was identified in the player's plays or via osu!-wide search */
    beatmap: BeatmapExtended | null
    /** the play the beatmap was identified from: plausibly the posted play itself, null when found via osu!-wide search */
    matchedScore: Score | null
    /** the player's highest-pp score */
    topPlay: Score | null
}

/** a beatmap identified from the player's scores or osu!-wide search (score is null for osu!-wide matches) */
interface BeatmapMatch {
    beatmap: BeatmapExtended
    score: Score | null
}

/** minimal shape needed to match a beatmap candidate from either a player's score or a beatmapset search result */
interface BeatmapCandidate {
    beatmap: { id: number; version: string }
    beatmapset: Beatmapset
    score: Score | null
}

/**
 * search for a beatmap in the player's recent best and recent plays, if not found then fall back to osu!-wide beatmapset search.
 * the old python bot also checked player events first (rank achievements), but v1 included events inline in get_user responses for free.
 * in v2, events require a separate /recent_activity call and only return beatmap title/url (no id), so it's not worth the extra request.
 */
export async function searchBeatmap(userId: number, beatmapStr: string, mode: Gamemode, mapper?: string | null): Promise<SearchResult> {
    const bestScores = await getUserBestScores(userId, mode, 100)

    // best scores are sorted by pp, so the first one is the player's top play
    const topPlay = !bestScores.error && bestScores.data.length > 0 ? bestScores.data[0]! : null

    const match = (await searchBest(bestScores, beatmapStr)) ?? (await searchRecent(userId, beatmapStr, mode)) ?? (await searchGlobal(beatmapStr, mode, mapper))
    return { beatmap: match?.beatmap ?? null, matchedScore: match?.score ?? null, topPlay }
}

/** search the player's top 100 scores from the last week */
async function searchBest(bestScores: { error: true } | { error: false; data: Score[] }, beatmapStr: string): Promise<BeatmapMatch | null> {
    if (bestScores.error) return null

    const oneWeekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000

    // skip scores older than a week. if score is missing ended_at then it gets computed as NaN and is kept
    const candidates: BeatmapCandidate[] = bestScores.data
        .filter(score => !(new Date(score.ended_at).getTime() < oneWeekAgo) && Boolean(score.beatmap && score.beatmapset))
        .map(score => ({ beatmap: score.beatmap!, beatmapset: score.beatmapset!, score }))

    return findMatch(candidates, beatmapStr)
}

/** search the player's 50 most recent plays */
async function searchRecent(userId: number, beatmapStr: string, mode: Gamemode): Promise<BeatmapMatch | null> {
    const recentScores = await getUserRecentScores(userId, mode, 50)
    if (recentScores.error) return null

    const seen = new Set<number>()
    const candidates: BeatmapCandidate[] = []
    for (const score of recentScores.data) {
        if (!score.beatmap || !score.beatmapset) continue
        if (seen.has(score.beatmap.id)) continue
        seen.add(score.beatmap.id)
        candidates.push({ beatmap: score.beatmap, beatmapset: score.beatmapset, score })
    }

    return findMatch(candidates, beatmapStr)
}

/** search across all osu! beatmapsets when the map wasn't in the player's plays */
async function searchGlobal(beatmapStr: string, mode: Gamemode, mapper?: string | null): Promise<BeatmapMatch | null> {
    const baseQuery = toSearchQuery(beatmapStr)
    if (!baseQuery) return null

    // include mapper in the first search so we get the matching set on songs that have multiple sets
    // if we don't find it, we will retry without it
    const mapperQuery = mapper ? toSearchQuery(`${beatmapStr} ${mapper}`) : null
    const queries = mapperQuery && mapperQuery !== baseQuery ? [mapperQuery, baseQuery] : [baseQuery]

    for (const query of queries) {
        const res = await searchBeatmapsets(query, mode)
        if (res.error) return null

        const match = await matchSearchResults(res.data.beatmapsets, beatmapStr, mode, mapper)
        if (match) return match
    }
    return null
}

/** match beatmapsets from global search against the post title */
async function matchSearchResults(beatmapsets: BeatmapsetSearchItem[], beatmapStr: string, mode: Gamemode, mapper?: string | null): Promise<BeatmapMatch | null> {
    // separate native ruleset beatmaps and converts so we can put the native ones BEFORE converts to pass to findMatch
    const native: BeatmapCandidate[] = []
    const converts: BeatmapCandidate[] = []

    for (const beatmapset of beatmapsets) {
        for (const beatmap of beatmapset.beatmaps) {
            if (beatmap.mode === mode) {
                native.push({ beatmap, beatmapset, score: null })
            } else if (mode !== "osu" && beatmap.mode === "osu") {
                converts.push({ beatmap, beatmapset, score: null })
            }
        }
    }

    const candidates = [...native, ...converts]
    if (!mapper) return findMatch(candidates, beatmapStr)

    // try to match beatmaps that have a matching mapper before the others
    const mapperMatches = candidates.filter(c => matchesMapper(c.beatmapset.creator, mapper))
    const others = candidates.filter(c => !matchesMapper(c.beatmapset.creator, mapper))
    return (await findMatch(mapperMatches, beatmapStr)) ?? (await findMatch(others, beatmapStr))
}

/**
 * find the first candidate whose map matches and fetch its beatmap data
 */
async function findMatch(candidates: BeatmapCandidate[], beatmapStr: string): Promise<BeatmapMatch | null> {
    // try to match all beatmaps on exact match first, then partial match, then matchesBeatmapStripped
    // matchesBeatmapStripped is used for the edge case where scoreposter adds or omits parenthesized data in a beatmap title
    // example: scoreposter adds "(new remix)" while map doesn't have that, or omits "(TV Size)" that is in the map, so we'll try to match without them
    for (const matches of [matchesBeatmapExact, matchesBeatmap, matchesBeatmapStripped]) {
        for (const candidate of candidates) {
            const apiStrs = scoreMapStrs(candidate.beatmap, candidate.beatmapset)
            if (!apiStrs.some(apiStr => matches(apiStr, beatmapStr))) continue

            const bmap = await getBeatmap(candidate.beatmap.id)
            if (!bmap.error) return { beatmap: bmap.data, score: candidate.score }
        }
    }
    return null
}

/** build all artist/title display string variants (romanized and unicode) for a beatmap */
function scoreMapStrs(beatmap: { version: string }, beatmapset: Pick<Beatmapset, "artist" | "artist_unicode" | "title" | "title_unicode">): string[] {
    const artists = new Set([beatmapset.artist])
    if (beatmapset.artist_unicode) artists.add(beatmapset.artist_unicode)

    const titles = new Set([beatmapset.title])
    if (beatmapset.title_unicode) titles.add(beatmapset.title_unicode)

    const strs: string[] = []
    for (const artist of artists) {
        for (const title of titles) {
            strs.push(`${artist} - ${title} [${beatmap.version}]`)
        }
    }
    return strs
}

/** check if two beatmap strings are an exact normalized match */
function matchesBeatmapExact(apiStr: string, titleStr: string): boolean {
    const a = normalizeBeatmapStr(apiStr)
    const t = normalizeBeatmapStr(titleStr)
    return Boolean(a && t && a === t)
}

/** check if two beatmap strings match (normalized, partial match) */
function matchesBeatmap(apiStr: string, titleStr: string): boolean {
    const a = normalizeBeatmapStr(apiStr)
    const t = normalizeBeatmapStr(titleStr)
    if (!a || !t) return false
    return a.includes(t) || t.includes(a)
}

/** like matchesBeatmap, but with parenthesized decorations removed from both strings ("Song (TV Size)" -> "Song") */
function matchesBeatmapStripped(apiStr: string, titleStr: string): boolean {
    const strippedApi = apiStr.replace(parensRegex, "")
    const strippedTitle = titleStr.replace(parensRegex, "")
    return (strippedApi !== apiStr || strippedTitle !== titleStr) && matchesBeatmap(strippedApi, strippedTitle)
}

/** check if a beatmapset's creator matches the mapper credit from the title (supports collab credits like "fartownik & nhlx") */
function matchesMapper(creator: string, mapper: string): boolean {
    const c = normalizeBeatmapStr(creator)
    const m = normalizeBeatmapStr(mapper)
    if (!c || !m) return false
    // &, +, /, and , aren't allowed in osu! usernames, but they're commonly used in scorepost titles to show set mapper and GD mapper
    // so we need to split on them before checking
    return c === m || m.split(/\s*(?:&|\+|\/|,)\s*/).includes(c)
}

/** clean up beatmap string for osu!'s beatmapset search (strip diff brackets and search operators) */
function toSearchQuery(str: string): string {
    return unescape(str)
        .replace(/[\\[\]()"+|~*=<>:-]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
}

/** normalize a beatmap string before comparing */
function normalizeBeatmapStr(str: string): string {
    return deburr(unescape(str)).toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-").replace(/\s+/g, " ").trim()
}

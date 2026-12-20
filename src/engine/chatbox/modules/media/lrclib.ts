/**
 * Finds synced lyrics on LRCLIB. Players rarely report the exact title, artist and
 * duration LRCLIB has on file, so an exact lookup is followed by wider searches.
 */

export interface LrclibTrack {
  title: string;
  artist: string;
  album?: string;
  /** Seconds. */
  duration: number;
}

export interface LrclibRecord {
  trackName?: string | null;
  artistName?: string | null;
  duration?: number | null;
  instrumental?: boolean;
  syncedLyrics?: string | null;
}

/**
 * Gets a path under LRCLIB's `/api/`. Resolves to null when LRCLIB has no such track, and
 * throws on anything temporary, so a rate limit never looks like a song without lyrics.
 */
export type LrclibRequest = (path: string, params: Record<string, string>) => Promise<unknown>;

export interface LrclibResult {
  synced: string | null;
  /** Which step answered, for the log. */
  via: "exact" | "search" | "cleaned search" | "text search" | "instrumental" | "none";
}

/** How far a search result's duration may be off the playing track, in seconds. */
export const DURATION_TOLERANCE = 20;

// Words that mark a different recording. Text with one of these is never cleaned away.
const VERSION_WORDS = /\b(?:live|remix|acoustic|cover|karaoke|instrumental|demo|sped|slowed|nightcore|unplugged)\b/i;
const BRACKET_NOISE = /\b(?:feat|ft|featuring|remaster(?:ed)?|official|video|audio|lyrics?|visuali[sz]er|explicit|4k|hd|hq|mv)\b|m\/v|^with\s/i;
const SUFFIX_NOISE = /\b(?:remaster(?:ed)?|single version|album version|original mix|mono|stereo|official|lyrics?)\b/i;

export function cleanArtist(artist: string): string {
  let name = artist.replace(/\s+-\s+topic$/i, "");
  if (/vevo$/i.test(name)) {
    // VEVO channels run the name together: TheWeekndVEVO.
    name = name.replace(/\s*vevo$/i, "").replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2");
  }
  name = name.split(/\s*[,;]\s*|\s+(?:feat|ft|featuring)\.?\s+/i)[0].trim();
  return name || artist;
}

export function cleanTitle(title: string, artist: string): string {
  let name = title
    .replace(/\s*[(\[（【]([^()\[\]（）【】]*)[)\]）】]/g, (whole, inner: string) =>
      BRACKET_NOISE.test(inner.trim()) && !VERSION_WORDS.test(inner) ? "" : whole)
    .replace(/\s+(?:feat|ft|featuring)\.?\s+[^()\[\]]*?(?=\s+-\s|\s*[(\[]|$)/i, "")
    .trim();

  const suffix = name.lastIndexOf(" - ");
  if (suffix > 0) {
    const text = name.slice(suffix + 3);
    if (SUFFIX_NOISE.test(text) && !VERSION_WORDS.test(text)) name = name.slice(0, suffix).trim();
  }

  const lead = name.indexOf(" - ");
  if (lead > 0 && sharesArtist(name.slice(0, lead), artist)) name = name.slice(lead + 3).trim();

  return name || title;
}

/** Letters and digits only, so punctuation, accents and spacing don't matter. */
function normalize(text: string): string {
  return text.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function artistNames(artist: string): string[] {
  return [artist, cleanArtist(artist), ...artist.split(/\s*[,;&]\s*|\s+(?:feat|ft|featuring|x)\.?\s+/i)]
    .map(normalize)
    .filter(Boolean);
}

function sharesArtist(a: string, b: string): boolean {
  const names = new Set(artistNames(a));
  return artistNames(b).some(name => names.has(name));
}

function isSameSong(record: LrclibRecord, track: LrclibTrack): boolean {
  if (!record.trackName || !record.artistName) return false;
  const title = normalize(cleanTitle(track.title, track.artist));
  return title.length > 0
    && title === normalize(cleanTitle(record.trackName, record.artistName))
    && sharesArtist(record.artistName, track.artist);
}

/**
 * The synced result closest in duration. Results that clearly are the same song go first,
 * so a remix with a closer duration doesn't win over the original.
 */
function pickClosest(results: unknown, track: LrclibTrack, sameSongOnly: boolean): string | null {
  if (!Array.isArray(results)) return null;
  const candidates = (results as LrclibRecord[])
    .filter(record => record?.syncedLyrics && typeof record.duration === "number")
    .map(record => ({
      synced: record.syncedLyrics as string,
      delta: Math.abs((record.duration as number) - track.duration),
      same: isSameSong(record, track),
    }))
    .filter(c => c.delta <= DURATION_TOLERANCE && (c.same || !sameSongOnly))
    .sort((a, b) => Number(b.same) - Number(a.same) || a.delta - b.delta);
  return candidates[0]?.synced ?? null;
}

export async function findSyncedLyrics(track: LrclibTrack, request: LrclibRequest): Promise<LrclibResult> {
  const { title, artist, album, duration } = track;

  const exact = await request("get", {
    artist_name: artist,
    track_name: title,
    duration: Math.round(duration).toString(),
    ...(album ? { album_name: album } : {}),
  }) as LrclibRecord | null;
  if (exact?.syncedLyrics) return { synced: exact.syncedLyrics, via: "exact" };
  if (exact?.instrumental) return { synced: null, via: "instrumental" };

  let synced = pickClosest(await request("search", { track_name: title, artist_name: artist }), track, false);
  if (synced) return { synced, via: "search" };

  const plainArtist = cleanArtist(artist);
  const plainTitle = cleanTitle(title, artist);
  if (plainArtist !== artist || plainTitle !== title) {
    synced = pickClosest(await request("search", { track_name: plainTitle, artist_name: plainArtist }), track, true);
    if (synced) return { synced, via: "cleaned search" };
  }

  // Free text can return other songs entirely, so only the same song counts.
  synced = pickClosest(await request("search", { q: `${plainTitle} ${plainArtist}` }), track, true);
  return synced ? { synced, via: "text search" } : { synced: null, via: "none" };
}

import { native } from "../../native";
import { moduleValues } from "../module-values";
import { mediaInfoOptions } from "$shared/chatbox/modules/media-info";
import { net } from "electron";
import { cacheData } from "../../persistence/cache";
import type { MediaCommand, MediaInfo } from "$shared/native-types";
import { AppModule } from "$shared/chatbox/module-base";
import { engineConfig } from "../../runtime/config";
import { findSyncedLyrics, type LrclibTrack } from "./media/lrclib";

const MEDIA_COMMANDS: Record<string, MediaCommand> = {
  toggle: "toggle-play-pause",
  resume: "resume",
  pause: "pause",
  next: "skip-track",
  previous: "previous-track",
};

interface LyricData {
  lyrics: {
    time: number,
    duration: number,
    text: string
  }[]
}

interface LyricsCacheEntry {
  at: number;
  data: LyricData | null;
  /** The lookup that produced a miss. See LYRIC_LOOKUP_VERSION. */
  v?: number;
}

type LyricsCache = Record<string, LyricsCacheEntry>;

const LRCLIB_HEADERS = {
  // LRCLIB's identification header, in the X- variant it accepts from browsers too.
  "X-User-Agent": `ADVOSC v${engineConfig.version} (https://github.com/thearmagan/advosc)`
};
const LRCLIB_TIMEOUT = 1000 * 15;

const LYRICS_CACHE_KEY = "LyricsCache";
const LYRICS_CACHE_TTL = 1000 * 60 * 60 * 24 * 2;
// Misses expire sooner, since people keep adding songs to LRCLIB.
const LYRICS_MISS_TTL = 1000 * 60 * 60 * 6;
// Raise this when the lookup gets better at finding songs, so misses cached by an
// older build are looked up again.
const LYRIC_LOOKUP_VERSION = 2;
// LRCLIB returns the whole LRC file as one string. It's parsed down to the
// fields below before caching, which keeps the cache file small.
const LYRICS_CACHE_MAX_ENTRIES = 150;
// How long the last line of a song stays on screen when the track duration is
// unknown.
const LYRIC_LAST_LINE_DURATION = 8;
const LYRIC_RETRY_DELAY = 1000 * 30;

function isFreshEntry(entry: LyricsCacheEntry | undefined, now: number): entry is LyricsCacheEntry {
  if (!entry || typeof entry.at !== "number") return false;
  if (entry.data) return now - entry.at <= LYRICS_CACHE_TTL;
  return entry.v === LYRIC_LOOKUP_VERSION && now - entry.at <= LYRICS_MISS_TTL;
}

/** Throws on rate limits and server errors, so those get retried and never cached. */
async function requestLrclib(path: string, params: Record<string, string>): Promise<unknown> {
  const res = await net.fetch(
    `https://lrclib.net/api/${path}?${new URLSearchParams(params).toString()}`,
    { headers: LRCLIB_HEADERS, signal: AbortSignal.timeout(LRCLIB_TIMEOUT) }
  );
  if (res.ok) return await res.json();
  if (res.status === 404 || res.status === 400) return null;
  throw new Error(`LRCLIB answered ${res.status}`);
}

export class MediaInfoModule extends AppModule {
  lastMediaInfo: MediaInfo | null = null;
  lastPositionUpdatedAt: number = 0;
  currentLyric: LyricData | null = null;
  lastLyricKey: string | null = null;
  lyricFetchQueue: Map<string, Promise<LyricData | null>> = new Map();
  lyricRetryAt: Map<string, number> = new Map();

  constructor() {
    super(mediaInfoOptions, moduleValues("MediaInfo"));

    native.media.onMediaInfo((info) => {
      if (
        info.position !== this.lastMediaInfo?.position ||
        info.playbackStatus !== this.lastMediaInfo?.playbackStatus
      ) {
        this.lastPositionUpdatedAt = Date.now();
      };
      this.lastMediaInfo = info;
    });

    setInterval(() => this.cleanLyricData(), 1000 * 60 * 60 * 24);
    this.cleanLyricData();
  }

  cleanLyricData() {
    const cache = this.readLyricsCache();
    const now = Date.now();
    for (const key in cache) {
      if (!isFreshEntry(cache[key], now)) delete cache[key];
    }
    this.writeLyricsCache(cache);
  }

  readLyricsCache(): LyricsCache {
    const cache = cacheData.get<LyricsCache>(LYRICS_CACHE_KEY, {});
    return (cache && typeof cache === "object" && !Array.isArray(cache)) ? cache : {};
  }

  writeLyricsCache(cache: LyricsCache): void {
    const entries = Object.entries(cache)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, LYRICS_CACHE_MAX_ENTRIES);
    cacheData.set(LYRICS_CACHE_KEY, Object.fromEntries(entries));
  }

  getEstimatedPosition(): number | undefined {
    if (this.lastMediaInfo?.position === undefined || this.lastMediaInfo.position === null) return undefined;
    const position = this.lastMediaInfo.position / 1000;
    if (this.lastMediaInfo.playbackStatus !== "Playing") return position;
    const elapsed = (Date.now() - this.lastPositionUpdatedAt) / 1000;
    const estimated = position + elapsed;
    const duration = this.lastMediaInfo.duration;
    if (duration !== undefined && duration !== null && duration > 0) {
      return Math.min(estimated, duration / 1000);
    }
    return estimated;
  }

  getLyricKey(info: MediaInfo): string | null {
    if (!info.title || !info.artist) return null;
    if (info.duration === undefined || info.duration === null || !Number.isFinite(info.duration) || info.duration <= 0) return null;
    return `${info.title};${info.artist};${(info.duration / 1000).toFixed(2)}`;
  }

  fetchCurrentLyric(): LyricData | null {
    if (!this.lastMediaInfo) return null;
    const cacheKey = this.getLyricKey(this.lastMediaInfo);
    if (!cacheKey) return null;

    if (this.lastLyricKey === cacheKey) return this.currentLyric;

    // The track changed — drop the previous track's lyrics so they can't leak
    // into the new one while the new fetch is in flight.
    this.currentLyric = null;

    // If a fetch is already in progress for this key, wait for it instead of
    // starting a second one.
    if (this.lyricFetchQueue.has(cacheKey)) return null;

    // Back off after a failed lookup instead of hammering the API every tick.
    const retryAt = this.lyricRetryAt.get(cacheKey);
    if (retryAt !== undefined && Date.now() < retryAt) return null;
    this.lyricRetryAt.delete(cacheKey);

    const { title, artist, album, duration } = this.lastMediaInfo;

    const fetchPromise = this.fetchLyrics({
      title: title!,
      artist: artist!,
      album: album || undefined,
      duration: duration! / 1000,
    }).then((result) => {
      // Only apply if the user is still on the same track.
      const stillCurrent = this.lastMediaInfo ? this.getLyricKey(this.lastMediaInfo) === cacheKey : false;
      if (result && stillCurrent) {
        this.lastLyricKey = cacheKey;
        this.currentLyric = result;
      } else if (!result) {
        // No lyrics (yet) — leave lastLyricKey unset so it can be retried.
        this.lyricRetryAt.set(cacheKey, Date.now() + LYRIC_RETRY_DELAY);
      }
      return result;
    }).catch((error) => {
      console.error("Lyric fetch error:", error);
      this.lyricRetryAt.set(cacheKey, Date.now() + LYRIC_RETRY_DELAY);
      return null;
    }).finally(() => {
      this.lyricFetchQueue.delete(cacheKey);
    });

    this.lyricFetchQueue.set(cacheKey, fetchPromise);

    // Return null while the fetch is still running
    return null;
  }

  getCurrentLyricLine(): string {
    if (!this.lastMediaInfo || this.lastMediaInfo.playbackStatus !== "Playing") return "";
    const lyric = this.fetchCurrentLyric();
    if (!lyric?.lyrics?.length) return "";
    const position = this.getEstimatedPosition();
    if (position === undefined) return "";
    const currentTime = position * 1000;
    const currentLine = lyric.lyrics.find(l => currentTime >= l.time && currentTime <= l.time + l.duration);
    return currentLine?.text || "";
  }

  /**
   * LRCLIB gives synced lyrics as a plain LRC file: one `[mm:ss.xx] text` line
   * per lyric, sometimes with several timestamps sharing the same text, plus
   * `[ar:...]`-style metadata tags that are skipped. Each line runs until the
   * next one starts.
   */
  parseLrc(lrc: string, trackDuration: number): LyricData["lyrics"] {
    const lines: LyricData["lyrics"] = [];

    for (const rawLine of lrc.split(/\r?\n/)) {
      const stamps = [...rawLine.matchAll(/\[(\d+):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
      if (!stamps.length) continue;
      const text = rawLine.slice(stamps[stamps.length - 1][0].length + stamps[stamps.length - 1].index!).trim();
      for (const stamp of stamps) {
        const minutes = Number(stamp[1]);
        const seconds = Number(stamp[2]);
        const fraction = stamp[3] ? Number(stamp[3]) / Math.pow(10, stamp[3].length) : 0;
        const time = minutes * 60 + seconds + fraction;
        if (!Number.isFinite(time)) continue;
        lines.push({ time: Math.round(time * 1000), duration: 0, text });
      }
    }

    lines.sort((a, b) => a.time - b.time);

    for (let i = 0; i < lines.length; i++) {
      const next = lines[i + 1];
      const end = next
        ? next.time
        : (trackDuration > 0 ? trackDuration * 1000 : lines[i].time + LYRIC_LAST_LINE_DURATION * 1000);
      lines[i].duration = Math.max(0, end - lines[i].time);
    }

    // Instrumental gaps come through as empty lines; they only exist to end the
    // previous line, so they're dropped after the durations are computed.
    return lines.filter(l => l.text.length > 0);
  }

  async fetchLyrics(track: LrclibTrack): Promise<LyricData | null> {
    const { title, artist, duration } = track;
    const cacheKey = encodeURIComponent(`${title};${artist};${duration.toFixed(2)}`);
    const cached = this.readLyricsCache()[cacheKey];
    if (isFreshEntry(cached, Date.now())) return cached.data || null;

    // A failed request throws out of here before anything is cached.
    const { synced, via } = await findSyncedLyrics(track, requestLrclib);

    let data: LyricData | null = null;
    if (synced) {
      const lines = this.parseLrc(synced, duration);
      if (lines.length) data = { lyrics: lines };
    }
    console.log(`Lyrics for "${title}" by "${artist}" (${Math.round(duration)} s): ${data ? "found" : "not found"}, ${via}.`);

    // Re-read the cache: another fetch may have written to it while awaiting.
    const cache = this.readLyricsCache();
    cache[cacheKey] = data
      ? { at: Date.now(), data }
      : { at: Date.now(), data: null, v: LYRIC_LOOKUP_VERSION };
    this.writeLyricsCache(cache);
    return data;
  }

  async runInput(inputId: string, args: Record<string, string>) {
    const command = MEDIA_COMMANDS[inputId];
    if (!command) return super.runInput(inputId, args);
    const result = await native.media.execute(command);
    if (!result.success) console.warn(`Media command ${command} failed: ${result.error}`);
  }

  async getPlaceholderValue(placeholder: string): Promise<string> {


    switch (placeholder) {
      case "Status":
        if (!this.lastMediaInfo) return "Unknown";
        return this.lastMediaInfo.playbackStatus;
      case "Position": {
        if (!this.lastMediaInfo) return "0";
        const pos = this.getEstimatedPosition();
        return pos !== undefined ? Math.floor(pos * 1000).toString() : "0";
      }
      case "Duration":
        if (!this.lastMediaInfo) return "0";
        return this.lastMediaInfo.duration !== undefined ? Math.floor(this.lastMediaInfo.duration).toString() : "0";
      case "AppName":
        if (!this.lastMediaInfo) return "";
        return (this.lastMediaInfo.appName || "")?.replace(/\.exe$/i, "");
      case "Artist":
        if (!this.lastMediaInfo) return "";
        return this.lastMediaInfo.artist || "";
      case "Album":
        if (!this.lastMediaInfo) return "";
        return this.lastMediaInfo.album || "";
      case "Track":
        if (!this.lastMediaInfo) return "";
        return this.lastMediaInfo.title || "";
      case "Lyric":
        return this.getCurrentLyricLine();
      default:
        return "";
    }
  }
}
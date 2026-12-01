// The Library's tracks, read through Aurral's API and kept in the plugin's data
// folder, so the files in slskd's folder can be compared with the whole
// Library, not only the tracks Aurral downloaded itself. Each run asks for the
// tracks with files added since it last looked, usually one call. The whole
// Library is read again once a week, over a few runs when it's big, to drop
// what was removed and catch files changed in place, which keep their time.
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

// Saved grouped by album and gzipped: about 1 MB for 50,000 tracks.
const FILE = "library.json.gz";
// What an earlier version saved, uncompressed, removed on the next save.
const OLD_FILE = "library.json";
const FULL_READ_EVERY_MS = 7 * 24 * 60 * 60_000;
const PAGE_SIZE = 100;

// Aurral's tier for a Library file, from the quality Aurral read from it, as
// its classifyAudioQuality does: bit depth and sample rate for FLAC, bitrate
// for MP3 and AAC. Null when Aurral couldn't tell.
export function tierOf(file) {
  const quality = file?.quality ?? {};
  const format = String(file?.format || quality.format || "").toLowerCase();
  const codec = String(quality.audioFormat || "").toLowerCase();
  if (format.includes("flac")) {
    const { sampleRate, bitsPerSample } = quality;
    if (!Number.isFinite(sampleRate) || !Number.isFinite(bitsPerSample)) return null;
    return bitsPerSample > 16 || sampleRate > 48000 ? "flac-hires" : "flac-standard";
  }
  const family = format.includes("mp3") || format.includes("mpeg")
    ? "mp3"
    : /m4a|mp4|aac/.test(format) && !/alac|lossless/.test(codec)
      ? "m4a"
      : null;
  const kbps = Number.isFinite(quality.bitrate) && quality.bitrate > 0 ? Math.round(quality.bitrate / 1000) : null;
  if (!family || !kbps || kbps < 128) return null;
  if (kbps >= 320) return `${family}-320`;
  if (kbps >= 256) return `${family}-256`;
  if (kbps >= 192) return `${family}-192`;
  return `${family}-128`;
}

// One entry per track and album it's on, with what matching needs: names,
// MusicBrainz recording, length, and the tier of each file Aurral has for it.
export function entriesOf(page) {
  const albums = new Map((page.albums ?? []).map((album) => [album.id, album]));
  const artists = new Map((page.artists ?? []).map((artist) => [artist.id, artist]));
  const entries = [];
  for (const track of page.items ?? []) {
    const files = (track.files ?? []).filter((file) => file.available !== false);
    if (!files.length) continue;
    const refs = track.albums?.length ? track.albums : [{ albumId: files[0].albumId }];
    for (const { albumId } of refs) {
      const album = albums.get(albumId);
      const own = files.filter((file) => file.albumId == null || file.albumId === albumId);
      if (!own.length) continue;
      entries.push({
        id: track.id,
        albumId,
        title: track.title,
        artist:
          track.artistName ||
          album?.albumArtist ||
          artists.get(album?.artistId)?.name ||
          "",
        albumArtist: album?.albumArtist || artists.get(album?.artistId)?.name || "",
        album: album?.title || track.metadata?.tags?.album || "",
        mbid: track.mbid || "",
        durationMs: own.find((file) => file.durationMs)?.durationMs ?? null,
        tiers: own.map(tierOf),
      });
    }
  }
  return entries;
}

// When the newest of a track's files was first seen by Aurral.
const addedAt = (track) =>
  Math.max(0, ...(track.files ?? []).filter((file) => file.available !== false).map((file) => file.createdAt ?? 0));

const query = (params) =>
  `/library?${new URLSearchParams({ kind: "tracks", pageSize: String(PAGE_SIZE), availableOnly: "true", ...params })}`;

// Entries grouped by album, so each album's title and artist are kept once,
// and each track as [id, albumId, title, artist, mbid, durationMs, tiers],
// with its artist null when it's the album's.
function pack(entries) {
  const albums = {};
  const tracks = entries.map((entry) => {
    albums[entry.albumId] ??= [entry.album, entry.albumArtist];
    const [, albumArtist] = albums[entry.albumId];
    return [entry.id, entry.albumId, entry.title, entry.artist === albumArtist ? null : entry.artist, entry.mbid || "", entry.durationMs, entry.tiers];
  });
  return { albums, tracks };
}

function unpack({ albums, tracks }) {
  return tracks.map(([id, albumId, title, artist, mbid, durationMs, tiers]) => {
    const [album, albumArtist] = albums[albumId] ?? ["", ""];
    return { id, albumId, title, artist: artist ?? albumArtist, albumArtist, album, mbid, durationMs, tiers };
  });
}

async function readSaved(dataFolder) {
  try {
    const saved = JSON.parse(await promisify(gunzip)(await fs.readFile(path.join(dataFolder, FILE))));
    if (saved.entries) saved.entries = unpack(saved.entries);
    if (saved.reading) saved.reading.entries = unpack(saved.reading.entries);
    return saved;
  } catch {
    return null;
  }
}

async function save(dataFolder, saved) {
  const packed = {
    ...saved,
    ...(saved.entries && { entries: pack(saved.entries) }),
    ...(saved.reading && { reading: { ...saved.reading, entries: pack(saved.reading.entries) } }),
  };
  const file = path.join(dataFolder, FILE);
  await fs.writeFile(`${file}.tmp`, await promisify(gzip)(JSON.stringify(packed)));
  await fs.rename(`${file}.tmp`, file);
  await fs.rm(path.join(dataFolder, OLD_FILE), { force: true });
}

// Without duplicates: a track can move between pages while the Library
// changes during a read.
function distinct(entries) {
  const seen = new Set();
  return entries.filter((entry) => {
    const key = `${entry.id}:${entry.albumId}`;
    return !seen.has(key) && seen.add(key);
  });
}

// The tracks with a file added since `since`, newest first, merged into the
// saved copy. Answers whether it got back to `since` within the time.
async function readNew(call, saved, until) {
  const { since } = saved;
  const fresh = [];
  let newest = saved.since;
  for (let page = 1; Date.now() < until; page++) {
    const answer = await call(query({ sort: "newest", page: String(page) }));
    const items = (answer.items ?? []).filter((track) => addedAt(track) >= saved.since);
    for (const track of items) newest = Math.max(newest, addedAt(track));
    fresh.push(...entriesOf({ ...answer, items }).map((entry) => ({ ...entry, addedAt: addedAt(items.find((track) => track.id === entry.id)) })));
    if (items.length < (answer.items ?? []).length || !answer.hasMore) {
      const ids = new Set(fresh.map((entry) => entry.id));
      saved.entries = distinct([...fresh, ...saved.entries.filter((entry) => !ids.has(entry.id))]);
      saved.since = newest;
      return { added: new Set(fresh.filter((entry) => entry.addedAt > since).map((entry) => entry.id)).size, done: true };
    }
  }
  return { added: 0, done: false };
}

// The Library's tracks, for up to `budgetMs`. A complete copy gets the tracks
// added since it last looked; once it's a week old, the whole Library is read
// again, carrying on from its page on the next runs while the old copy serves.
// Answers { entries, complete, readAt, added, speed, progress }, with entries null
// when no complete copy exists yet.
export async function library(read, dataFolder, budgetMs, now = Date.now()) {
  const until = Date.now() + budgetMs;
  // How fast Aurral answers, for the run's log.
  const speed = { kind: null, calls: 0, ms: 0, tracks: 0 };
  const call = async (path) => {
    const started = Date.now();
    try {
      const page = await read(path);
      speed.tracks += page.items?.length ?? 0;
      return page;
    } finally {
      speed.calls += 1;
      speed.ms += Date.now() - started;
    }
  };
  const saved = (await readSaved(dataFolder)) ?? {};
  let added = null;
  const answer = () => ({
    entries: saved.entries ?? null,
    complete: Boolean(saved.entries) && !saved.reading,
    readAt: saved.readAt ?? null,
    added,
    speed,
    progress: saved.reading ? { read: saved.reading.entries.length, total: saved.reading.total } : null,
  });
  try {
    if (saved.entries && !saved.reading && now - saved.readAt < FULL_READ_EVERY_MS) {
      speed.kind = "new";
      const { added: count, done } = await readNew(call, saved, until);
      if (done) {
        added = count;
        await save(dataFolder, saved);
      }
      return answer();
    }
    if (!saved.reading) {
      // What's newest now: files added from here on are found by later runs' reads of what's new.
      const first = await call(query({ sort: "newest", page: "1", pageSize: "1" }));
      saved.reading = { page: 1, entries: [], startedAt: now, total: first.total ?? null, since: addedAt(first.items?.[0] ?? {}) };
    }
    speed.kind = "full";
    const { reading } = saved;
    while (Date.now() < until) {
      const page = await call(query({ page: String(reading.page) }));
      reading.entries.push(...entriesOf(page));
      reading.total = page.total ?? reading.total;
      reading.page += 1;
      if (!page.hasMore) {
        saved.entries = distinct(reading.entries);
        saved.readAt = reading.startedAt;
        saved.since = reading.since;
        delete saved.reading;
        break;
      }
    }
  } catch (error) {
    console.warn(`Couldn't read the Library's tracks from Aurral: ${error.message}`);
  }
  await save(dataFolder, saved);
  return answer();
}

// The album's tracks as the Library has them now, to check just before a file
// is deleted for one of them that Aurral still has it at that quality.
export async function albumNow(call, albumId) {
  const entries = [];
  for (let page = 1; ; page++) {
    const answer = await call(query({ albumId: String(albumId), page: String(page) }));
    entries.push(...entriesOf(answer).filter((entry) => entry.albumId === albumId));
    if (!answer.hasMore) return entries;
  }
}

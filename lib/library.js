// The Library's tracks for the albums in slskd's folder, looked up through
// Aurral's search and kept in the plugin's data folder. The cost follows the
// folder, about one call for each album in it, not the size of the Library:
// a Library of 20,000 artists costs no more than one of 200. Each album is
// looked up once, then again after REFRESH_MS. For an album the Library
// doesn't have, the first page of its artist's tracks says whether the
// artist is there. Each run also asks for the tracks with files added since
// it last looked, usually one call, and adds them to the albums and artists
// they belong to, so new music and upgrades count from the next run.
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { callsLeft } from "./aurral.js";
import { warn } from "./log.js";
import { core, cutFrom, normal } from "./match.js";

const FILE = "lookups.json.gz";
const VERSION = 2;
const REFRESH_MS = 30 * 24 * 60 * 60_000;
const PAGE_SIZE = 100;
// Search results are sorted by name, so an exact match comes before longer
// names that start with it; a search that fills more pages than this is
// too broad to be worth reading on.
const MAX_SEARCH_PAGES = 3;
// For an album the Library doesn't have, this many pages of its artist's
// tracks are enough to say the artist is there, and usually where the song is.
const MAX_ARTIST_PAGES = 3;
const SAVE_EVERY_MS = 30_000;
// Lookups stop for the run while fewer calls than this are left of the
// plugin's share of Aurral's API, so they never wait on it and the run's
// deleting and placing files, and the next run, still have calls.
const CALLS_KEPT = 300;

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
    for (const { albumId, trackNumber, discNumber } of refs) {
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
        trackNumber: trackNumber || null,
        discNumber: discNumber || null,
        // Aurral's album MusicBrainz ids: its release, and its release group.
        releaseMbid: album?.mbid || "",
        albumMbid: album?.releaseGroupMbid || "",
      });
    }
  }
  return entries;
}

// When the newest of a track's files was first seen by Aurral.
const addedAt = (track) =>
  Math.max(0, ...(track.files ?? []).filter((file) => file.available !== false).map((file) => file.createdAt ?? 0));

const pageOf = (kind, params) =>
  `/library?${new URLSearchParams({ kind, pageSize: String(PAGE_SIZE), availableOnly: "true", ...params })}`;
const query = (params) => pageOf("tracks", params);

// The artist and album words to search for: without "feat." credits, a
// leading "The", or anything in brackets, which the Library's names may not have.
const searchArtist = (name) =>
  String(name ?? "")
    .replace(/\s+(feat|ft|featuring)\.?\s.*$/i, "")
    .replace(/^the\s+/i, "")
    .trim();
const searchAlbum = (title) => String(title ?? "").replace(/\s*[[(][^\])]*[\])]/g, "").trim();
const artistKey = (name) => normal(searchArtist(name));
const albumKey = (artist, album) => `${artistKey(artist)}\u0000${core(album)}`;

// The albums in slskd's folder, by album artist (or artist) and album, with
// their files and the artist names to search for.
export function albumsIn(files) {
  const albums = new Map();
  for (const [relative, file] of Object.entries(files)) {
    const artist = file.albumArtist || file.artist;
    if (!artistKey(artist) || !core(file.album)) continue;
    const key = albumKey(artist, file.album);
    let album = albums.get(key);
    if (!album) albums.set(key, (album = { album: file.album, artists: [], relatives: [] }));
    album.relatives.push(relative);
    for (const name of [file.albumArtist, file.artist])
      if (artistKey(name) && album.artists.length < 3 && !album.artists.some((other) => artistKey(other) === artistKey(name)))
        album.artists.push(name);
  }
  return albums;
}

// Each entry as [id, albumId, title, artist, albumArtist, album, mbid,
// durationMs, tiers, trackNumber, discNumber, releaseMbid, albumMbid].
const pack = (entries) =>
  entries.map((e) => [e.id, e.albumId, e.title, e.artist, e.albumArtist, e.album, e.mbid || "", e.durationMs, e.tiers,
    e.trackNumber ?? null, e.discNumber ?? null, e.releaseMbid || "", e.albumMbid || ""]);
const unpack = (rows) =>
  rows.map(([id, albumId, title, artist, albumArtist, album, mbid, durationMs, tiers, trackNumber = null, discNumber = null, releaseMbid = "", albumMbid = ""]) =>
    ({ id, albumId, title, artist, albumArtist, album, mbid, durationMs, tiers, trackNumber, discNumber, releaseMbid, albumMbid }));

async function readSaved(dataFolder) {
  try {
    const saved = JSON.parse(await promisify(gunzip)(await fs.readFile(path.join(dataFolder, FILE))));
    if (saved.version !== VERSION) return null;
    for (const group of [saved.albums, saved.artists]) for (const item of Object.values(group)) item.entries = unpack(item.entries);
    return saved;
  } catch {
    return null;
  }
}

async function save(dataFolder, saved) {
  const packGroup = (group) =>
    Object.fromEntries(Object.entries(group).map(([key, item]) => [key, { ...item, entries: pack(item.entries) }]));
  const packed = { ...saved, albums: packGroup(saved.albums), artists: packGroup(saved.artists) };
  const file = path.join(dataFolder, FILE);
  await fs.writeFile(`${file}.tmp`, await promisify(gzip)(JSON.stringify(packed)));
  await fs.rename(`${file}.tmp`, file);
}

// Without duplicates: a track shows up again when a lookup or a check for new
// files finds it twice.
function distinct(entries) {
  const seen = new Set();
  return entries.filter((entry) => {
    const key = `${entry.id}:${entry.albumId}`;
    return !seen.has(key) && seen.add(key);
  });
}

// Puts each entry in the cached albums and artists it belongs to, replacing
// what was cached for the same track.
function merge(saved, entries) {
  for (const entry of entries) {
    const targets = [
      ...new Set([albumKey(entry.albumArtist, entry.album), albumKey(entry.artist, entry.album)]),
    ].map((key) => saved.albums[key]);
    targets.push(...new Set([artistKey(entry.artist), artistKey(entry.albumArtist)].map((key) => saved.artists[key])));
    for (const target of targets.filter(Boolean)) {
      target.entries = target.entries.filter((other) => !(other.id === entry.id && other.albumId === entry.albumId));
      target.entries.push(entry);
    }
  }
}

// The tracks with a file added since the last look, newest first, merged into
// the cache. Answers how many there were, or null when time ran out first.
async function readNew(call, saved, until) {
  const fresh = [];
  let newest = saved.since;
  for (let page = 1; Date.now() < until; page++) {
    const answer = await call(query({ sort: "newest", page: String(page) }));
    const items = (answer.items ?? []).filter((track) => addedAt(track) >= saved.since);
    for (const track of items) newest = Math.max(newest, addedAt(track));
    fresh.push(...items.filter((track) => addedAt(track) > saved.since).map((track) => track.id));
    merge(saved, entriesOf({ ...answer, items }));
    if (items.length < (answer.items ?? []).length || !answer.hasMore) {
      saved.since = newest;
      return new Set(fresh).size;
    }
  }
  return null;
}

// The Library's albums or artists matching a search, up to MAX_SEARCH_PAGES,
// with the artists the albums' pages name.
async function search(call, kind, text) {
  const found = { items: [], artists: [] };
  for (let page = 1; page <= MAX_SEARCH_PAGES; page++) {
    const answer = await call(pageOf(kind, { query: text, page: String(page) }));
    found.items.push(...(answer.items ?? []));
    found.artists.push(...(answer.artists ?? []));
    if (!answer.hasMore) break;
  }
  return found;
}

// The Library's tracks for an album or artist, by its id.
async function tracksOf(call, params, maxPages = Infinity) {
  const entries = [];
  for (let page = 1; page <= maxPages; page++) {
    const answer = await call(query({ ...params, page: String(page) }));
    entries.push(...entriesOf(answer));
    if (!answer.hasMore) break;
  }
  return entries;
}

// The Library's tracks for one album in slskd's folder, for each of its
// artist names until one finds it. First a search of the Library's tracks
// for the artist and title: when the answer fits on one page, it holds every
// track of that album, so one call settles it. A broader answer, like one for
// a common title, goes to a search of the Library's albums instead, keeping
// those with exactly that title and artist, and then their tracks by album id.
// Without Aurral's search index, a search matches text inside one field
// only, so the title alone is searched for, among the albums.
async function lookUpAlbum(call, { album, artists }, wordsAcrossFields = true) {
  const wanted = new Set(artists.map(artistKey));
  // The album, or one whose title its tag is the start of, cut off: matching
  // decides later whether that's confirmed.
  const isIt = (title, ...names) =>
    (core(title) === core(album) || cutFrom(core(title), core(album))) && names.some((name) => wanted.has(artistKey(name)));
  for (const artist of wordsAcrossFields ? artists : artists.slice(0, 1)) {
    const text = `${searchArtist(artist)} ${searchAlbum(album)}`;
    if (wordsAcrossFields) {
      const answer = await call(query({ query: text, page: "1" }));
      if (!answer.hasMore) {
        const entries = entriesOf(answer).filter((entry) => isIt(entry.album, entry.albumArtist, entry.artist));
        if (entries.length) return distinct(entries);
        continue;
      }
    }
    const found = await search(call, "albums", wordsAcrossFields ? text : searchAlbum(album));
    const names = new Map(found.artists.map((each) => [each.id, each.name]));
    const ids = found.items.filter((item) => isIt(item.title, item.albumArtist, names.get(item.artistId))).map((item) => item.id);
    if (!ids.length) continue;
    const entries = [];
    for (const id of ids) entries.push(...(await tracksOf(call, { albumId: String(id) })).filter((entry) => entry.albumId === id));
    return distinct(entries);
  }
  return [];
}

// The first MAX_ARTIST_PAGES of an artist's tracks, when the Library has an
// artist of exactly that name.
async function lookUpArtist(call, name) {
  const found = await search(call, "artists", searchArtist(name));
  const artist = found.items.find((item) => artistKey(item.name) === artistKey(name));
  return artist ? tracksOf(call, { artistId: String(artist.id) }, MAX_ARTIST_PAGES) : [];
}

// The Library's tracks for the albums in slskd's folder, looking up the ones
// not looked up yet, then the oldest, for up to `budgetMs`. Answers { entries,
// pending, added, speed, albums }: `pending` holds the files whose album isn't
// looked up yet, and `speed` the calls for new files and for lookups.
export async function lookUp(read, dataFolder, files, budgetMs, now = Date.now()) {
  const until = Date.now() + budgetMs;
  const speed = { new: { calls: 0, ms: 0 }, lookups: { calls: 0, ms: 0, albums: 0, artists: 0 } };
  let kind = "new";
  const call = async (path) => {
    const started = Date.now();
    try {
      return await read(path);
    } finally {
      speed[kind].calls += 1;
      speed[kind].ms += Date.now() - started;
    }
  };
  const saved = (await readSaved(dataFolder)) ?? { version: VERSION, since: null, albums: {}, artists: {} };
  const wanted = albumsIn(files);
  for (const key of Object.keys(saved.albums)) if (!wanted.has(key)) delete saved.albums[key];
  let added = null;
  try {
    if (saved.since == null) {
      // What's newest now: files added from here on are found by each run's check for new files.
      const first = await call(query({ sort: "newest", page: "1", pageSize: "1" }));
      saved.since = addedAt(first.items?.[0] ?? {});
    } else added = await readNew(call, saved, until);
    // Whether a search finds words from different fields, like an artist and
    // an album, as it does with Aurral's search index: a track the Library has
    // is searched for by its artist and album.
    if (!saved.search || now - saved.search.at > REFRESH_MS) {
      const [sample] = entriesOf(await call(query({ sort: "newest", page: "1", pageSize: "1" })));
      if (sample) {
        const found = await call(query({ query: `${searchArtist(sample.albumArtist || sample.artist)} ${searchAlbum(sample.album)}`, pageSize: "1" }));
        saved.search = { at: now, wordsAcrossFields: (found.total ?? 0) > 0 };
        if (!saved.search.wordsAcrossFields)
          warn("Aurral's Library search can't find an artist and album together, maybe because its search index isn't available, so albums are looked up by title alone, which is slower");
      }
    }
    kind = "lookups";
    // Albums never looked up first, then the oldest. One looked up before the
    // plugin kept track numbers and MusicBrainz ids counts as old.
    const at = (key) => (saved.albums[key] ? (saved.albums[key].positions ? saved.albums[key].at : 1) : 0);
    const due = [...wanted.keys()]
      .filter((key) => !saved.albums[key] || !saved.albums[key].positions || now - saved.albums[key].at > REFRESH_MS)
      .sort((left, right) => at(left) - at(right));
    // Saved as it goes, so a run Aurral stops keeps what it looked up.
    let savedAt = Date.now();
    const saveNow = async () => {
      if (Date.now() - savedAt < SAVE_EVERY_MS) return;
      await save(dataFolder, saved);
      savedAt = Date.now();
    };
    const room = () => Date.now() < until && callsLeft() > CALLS_KEPT;
    for (const key of due) {
      if (!room()) break;
      saved.albums[key] = { at: now, positions: true, entries: await lookUpAlbum(call, wanted.get(key), saved.search?.wordsAcrossFields !== false) };
      speed.lookups.albums += 1;
      await saveNow();
    }
    // The artists of the albums the Library doesn't have.
    const missing = new Map();
    for (const [key, album] of wanted) {
      const looked = saved.albums[key];
      if (!looked || looked.entries.some((entry) => core(entry.album) === core(album.album))) continue;
      for (const name of album.artists) if (!missing.has(artistKey(name))) missing.set(artistKey(name), name);
    }
    for (const key of Object.keys(saved.artists)) if (!missing.has(key)) delete saved.artists[key];
    for (const [key, name] of missing) {
      if (!room()) break;
      if (saved.artists[key] && now - saved.artists[key].at <= REFRESH_MS) continue;
      saved.artists[key] = { at: now, entries: await lookUpArtist(call, name) };
      speed.lookups.artists += 1;
      await saveNow();
    }
  } catch (error) {
    warn(`Couldn't look up slskd's albums in the Library: ${error.message}`);
  }
  await save(dataFolder, saved);
  const pending = new Set();
  for (const [key, album] of wanted) if (!saved.albums[key]) for (const relative of album.relatives) pending.add(relative);
  const entries = distinct([...Object.values(saved.albums), ...Object.values(saved.artists)].flatMap((item) => item.entries));
  const done = [...wanted.keys()].filter((key) => saved.albums[key]).length;
  return { entries, pending, added, speed, albums: { total: wanted.size, done } };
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

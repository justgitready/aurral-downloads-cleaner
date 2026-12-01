// Why each audio file left in slskd's folder stays, from what the Library has.
// The same matching picks the files the Library already has at the same
// quality or better, which "Delete files the Library already has" deletes.
import path from "node:path";
import { QUIET_MS } from "./clean.js";
import { better, candidates, comparableTier, core, lookupOf, noBetter, normal, qualityName, rank } from "./match.js";

const MATCH_SLACK_MS = 10_000;

const ranked = (profile, tier) => Boolean(tier) && profile.order.includes(tier);

// The best of a Library track's files by the profile, or null when Aurral
// couldn't rate any of them.
export function bestTier(profile, tiers) {
  return (
    tiers
      .filter((tier) => ranked(profile, tier))
      .sort((left, right) => rank(profile, left) - rank(profile, right))[0] ?? null
  );
}

const asJob = (entry) => ({
  trackName: entry.title,
  artistName: entry.artist,
  albumName: entry.album,
  trackMbid: entry.mbid,
  durationMs: entry.durationMs,
  trackNumber: entry.trackNumber,
  discNumber: entry.discNumber,
  releaseMbid: entry.releaseMbid,
  albumMbid: entry.albumMbid,
});

// Each file's Library tracks: the same title and artist, or MusicBrainz
// recording, on the same album, within 10 seconds of the track's length, as
// the plugin matches missing tracks. A file whose album tag looks cut off
// from the Library's, with nothing about the file itself confirming it,
// counts when most other files in its folder are tracks of that same album.
// The ones that don't are in `unconfirmed`, by file.
export function libraryMatches(entries, files) {
  const lookup = lookupOf(files);
  const matches = new Map();
  const maybe = [];
  for (const entry of entries)
    for (const { relative, album } of candidates(lookup, asJob(entry), null, null, { unconfirmed: true })) {
      if (album === "unconfirmed") {
        maybe.push([relative, entry]);
        continue;
      }
      const list = matches.get(relative);
      if (list) list.push(entry);
      else matches.set(relative, [entry]);
    }
  // Each folder's files by the Library album they're confirmed to be on.
  const folders = new Map();
  for (const [relative, list] of matches) {
    const folder = path.dirname(relative);
    const albums = folders.get(folder) ?? new Map();
    folders.set(folder, albums);
    for (const albumId of new Set(list.map((entry) => entry.albumId))) albums.set(albumId, (albums.get(albumId) ?? 0) + 1);
  }
  const counts = new Map();
  for (const relative of Object.keys(files)) counts.set(path.dirname(relative), (counts.get(path.dirname(relative)) ?? 0) + 1);
  const unconfirmed = new Map();
  for (const [relative, entry] of maybe) {
    const folder = path.dirname(relative);
    const others = (counts.get(folder) ?? 1) - 1;
    const agree = folders.get(folder)?.get(entry.albumId) ?? 0;
    if (others >= 2 && agree * 2 > others) {
      const list = matches.get(relative);
      if (list) list.push(entry);
      else matches.set(relative, [entry]);
    } else if (!matches.has(relative)) unconfirmed.set(relative, entry);
  }
  for (const relative of matches.keys()) unconfirmed.delete(relative);
  return { matches, unconfirmed };
}

// The Library's tracks by title and artist, to say why a file that matches
// none of them confidently comes close.
function looseIndex(entries) {
  const byTitle = new Map();
  const artists = new Set();
  for (const entry of entries) {
    for (const key of new Set([normal(entry.title), core(entry.title)])) {
      if (!key) continue;
      const list = byTitle.get(key);
      if (list) list.push(entry);
      else byTitle.set(key, [entry]);
    }
    for (const name of [entry.artist, entry.albumArtist]) if (normal(name)) artists.add(normal(name));
  }
  return { byTitle, artists };
}

const sameArtist = (file, entry) => {
  const want = [entry.artist, entry.albumArtist].map(normal).filter(Boolean);
  return [file.artist, file.albumArtist]
    .map(normal)
    .filter(Boolean)
    .some((name) => want.some((other) => other === name || other.startsWith(name) || name.startsWith(other)));
};

const seconds = (ms) => Math.round(ms / 1000);
const quote = (file) => [file.artist, file.album].filter(Boolean).join(" - ") || "no tags";

// Each reason a file stays, as the run's summary names it.
export const REASONS = {
  recent: "changed in the last 30 minutes",
  placed: "handed to Aurral, not taken yet",
  open: "tracks of downloads Aurral hasn't finished",
  fills: "fill missing or cutoff-unmet tracks, on a later run or turned down by Aurral",
  pending: "not looked up in the Library yet; the next runs do",
  owned: "the Library has them as good or better, deleted once a later run has checked them with Aurral",
  ownedOff: "the Library has them as good or better (Delete files the Library already has is off)",
  ownedUnsure: "the Library seems to have them, but tags, album, or length are missing to be sure",
  better: "better than the Library's copy, which already meets your cutoff",
  betterUnlisted: "better than the Library's copy, but Aurral doesn't list the track as cutoff unmet",
  libraryUnrated: "Aurral couldn't rate the Library's copy",
  unranked: "a quality your profile can't compare with the Library's copy",
  otherAlbumOwned: "the Library has the song as good or better on another album, deleted once a later run has checked them with Aurral",
  otherAlbumOff: "the Library has the song as good or better on another album (Delete files the Library already has is off)",
  otherAlbum: "the Library has the song on another album, but not as good, or not the same length or version, or one is live",
  albumCut: "the album tag looks cut off from the Library's album, and nothing confirms it",
  length: "the Library has the song, but its length differs by more than 10 seconds",
  artistOnly: "the artist is in the Library, the song isn't",
  untagged: "no tags, and the name matches nothing in the Library",
  notInLibrary: "not in the Library",
};

// Words in a title's brackets that make it a different recording, like
// "(Live)" or "[Remix]", rather than the same one reissued.
const VERSION_WORDS = /\b(live|remix|mix|acoustic|demo|instrumental|karaoke|cover|edit|version|session|rehearsal|unplugged|orchestral|reprise|rework|dub)\b/i;
const brackets = (title) => (String(title ?? "").match(/[[(][^\])]*[\])]/g) ?? []).join(" ");

// Whether a file and a Library track on another album are the same recording:
// the same artist, the same title (or one differing only by brackets that
// don't name a live, remix, or other version), both tagged with a length,
// within 10 seconds of each other, neither album live. slskd finds songs, not albums, so a
// download is often the Library's song from a compilation or another release.
// An album that looks like a live recording, like "Live at Wembley",
// "MTV Unplugged", or "Alive in Concert". Its tracks rarely say "(Live)".
const LIVE_ALBUM = /\b(live|alive|unplugged|in concert|concert|on stage|bootleg)\b/i;
const live = (album) => LIVE_ALBUM.test(String(album ?? ""));

function sameRecording(file, entry) {
  // A live track never stands in for a studio one, or the other way round,
  // and two live albums are different concerts.
  if (live(file.album) || live(entry.album)) return false;
  if (!file.tagged || !file.durationMs || !entry.durationMs) return false;
  if (Math.abs(file.durationMs - entry.durationMs) > MATCH_SLACK_MS) return false;
  const artists = [entry.artist, entry.albumArtist].map(normal).filter(Boolean);
  if (![file.artist, file.albumArtist].map(normal).some((name) => name && artists.includes(name))) return false;
  if (normal(file.title) === normal(entry.title)) return true;
  return core(file.title) === core(entry.title) && !VERSION_WORDS.test(`${brackets(file.title)} ${brackets(entry.title)}`);
}

// A file the Library has on another album, at the same quality or better:
// deleted like a file the Library has on its own album.
function ownedElsewhere(profile, relative, file, near, settings) {
  const entry = near
    .filter((each) => sameRecording(file, each))
    .map((each) => ({ entry: each, tier: bestTier(profile, each.tiers) }))
    .filter(({ tier }) => tier && noBetter(profile, file, tier, relative))
    .sort((left, right) => rank(profile, left.tier) - rank(profile, right.tier))[0];
  if (!entry) return null;
  const name = qualityName(file, relative);
  const why = `the Library has ${entry.entry.artist} - ${entry.entry.title} on another album, ${entry.entry.album}, as ${entry.tier}, ${comparableTier(file) === entry.tier ? "the same quality" : `better than this ${name}`}, and the same length within 10 seconds`;
  if (settings.deleteOwned !== true)
    return { key: "otherAlbumOff", detail: `${why}. Delete files the Library already has is off`, entry: entry.entry };
  return { key: "otherAlbumOwned", detail: `${why}. It's deleted once a run has checked it with Aurral`, why, entry: entry.entry, tier: entry.tier };
}

// Why a file isn't deleted for the Library having its song on another album.
function whyNotSame(profile, relative, file, near) {
  if (!file.tagged) return ", and this file has no tags to be sure";
  if (!file.durationMs || !near.some((entry) => entry.durationMs)) return ", and a length is missing to be sure";
  const same = near.filter((entry) => sameRecording(file, entry));
  if (!same.length && (live(file.album) || near.every((entry) => live(entry.album))))
    return live(file.album) ? ", and this file is from a live album" : ", and the Library's is from a live album";
  if (!same.length) {
    const close = near.some((entry) => entry.durationMs && Math.abs(entry.durationMs - file.durationMs) <= MATCH_SLACK_MS);
    if (!close) return `, and its length differs by more than 10 seconds (${seconds(near.find((entry) => entry.durationMs).durationMs)}s, this file ${seconds(file.durationMs)}s)`;
    return ", and the title or artist names another version";
  }
  const tiers = same.map((entry) => bestTier(profile, entry.tiers)).filter(Boolean);
  if (!tiers.length) return ", and Aurral couldn't rate the Library's copy";
  return `, and this ${qualityName(file, relative)} is better than the Library's ${tiers[0]}, or can't be compared with it`;
}

// Why `file` stays. `sets` holds the files the run is using or that fill a
// track; `matches` and `loose` come from the Library's tracks.
export function reasonFor(relative, file, { profile, sets, matches, unconfirmed, loose, settings, now, pending }) {
  if (now - file.mtimeMs < QUIET_MS) return { key: "recent", detail: REASONS.recent };
  if (sets.placed.has(relative)) return { key: "placed", detail: "handed to Aurral, which hasn't taken it yet" };
  if (sets.open.has(relative)) return { key: "open", detail: `the track of a download Aurral hasn't finished: ${sets.open.get(relative)}` };
  if (sets.fills.has(relative)) return { key: "fills", detail: `fills ${sets.fills.get(relative)}, on a later run or after Aurral turned it down` };
  if (pending?.has(relative)) return { key: "pending", detail: "not looked up in the Library yet; the next runs do" };
  const found = matches.get(relative);
  if (found?.length) {
    const entry = found
      .map((each) => ({ entry: each, tier: bestTier(profile, each.tiers) }))
      .sort((left, right) => (left.tier ? rank(profile, left.tier) : Infinity) - (right.tier ? rank(profile, right.tier) : Infinity))[0];
    const track = `${entry.entry.artist} - ${entry.entry.title} on ${entry.entry.album}`;
    if (!entry.tier) return { key: "libraryUnrated", detail: `the Library has ${track}, but Aurral couldn't rate its copy` };
    const name = qualityName(file, relative);
    if (better(profile, file, entry.tier)) {
      const meets = rank(profile, entry.tier) <= rank(profile, profile.cutoff);
      const about = { entry: entry.entry, libraryTier: entry.tier };
      return meets
        ? { key: "better", detail: `better (${name}) than the Library's ${track} (${entry.tier}), which already meets your cutoff (${profile.cutoff})`, ...about }
        : { key: "betterUnlisted", detail: `better (${name}) than the Library's ${track} (${entry.tier}), but Aurral doesn't list it as cutoff unmet`, ...about };
    }
    if (!noBetter(profile, file, entry.tier, relative))
      return { key: "unranked", detail: `the Library has ${track} as ${entry.tier}, but this file's quality (${name}) can't be compared with it by your profile` };
    const why = `the Library has ${track} as ${entry.tier}, ${comparableTier(file) === entry.tier ? "the same quality" : `better than this ${name}`}`;
    if (!file.tagged || !file.album || !file.durationMs || !entry.entry.durationMs)
      return { key: "ownedUnsure", detail: `${why}, but this file has no ${!file.tagged ? "tags" : !file.album ? "album tag" : "length"} to be sure`, entry: entry.entry };
    if (settings.deleteOwned !== true)
      return { key: "ownedOff", detail: `${why}. Delete files the Library already has is off`, entry: entry.entry };
    return { key: "owned", detail: `${why}. It's deleted once a run has checked it with Aurral`, why, entry: entry.entry, tier: entry.tier };
  }
  const cut = unconfirmed?.get(relative);
  if (cut)
    return { key: "albumCut", detail: `the Library has ${cut.artist} - ${cut.title} on ${cut.album}; this file's album tag, ${file.album}, looks cut off from it, but neither its folder name, its track number, nor the rest of its folder confirms it` };
  const near = [
    ...(loose.byTitle.get(normal(file.title)) ?? []),
    ...(loose.byTitle.get(core(file.title)) ?? []),
  ].filter((entry) => sameArtist(file, entry));
  if (near.length) {
    const album = core(file.album);
    const sameAlbum = near.filter((entry) => !album || !core(entry.album) || core(entry.album) === album);
    if (!sameAlbum.length) {
      const elsewhere = ownedElsewhere(profile, relative, file, near, settings);
      if (elsewhere) return elsewhere;
      return { key: "otherAlbum", detail: `the Library has ${near[0].artist} - ${near[0].title} on ${near[0].album}, not on ${file.album}${whyNotSame(profile, relative, file, near)}` };
    }
    const off = sameAlbum.find((entry) => entry.durationMs && file.durationMs);
    if (off && Math.abs(off.durationMs - file.durationMs) > MATCH_SLACK_MS)
      return { key: "length", detail: `the Library's ${off.artist} - ${off.title} is ${seconds(off.durationMs)}s, this file ${seconds(file.durationMs)}s` };
  }
  if ([file.artist, file.albumArtist].map(normal).some((name) => name && loose.artists.has(name)))
    return { key: "artistOnly", detail: `the Library has ${file.artist}, but not this song (${quote(file)})` };
  if (!file.tagged) return { key: "untagged", detail: "no tags, and its name matches nothing in the Library" };
  return { key: "notInLibrary", detail: `not in the Library (${quote(file)})` };
}

// The reason for every file, by file.
export function explainAll(files, context) {
  const loose = looseIndex(context.entries);
  const { matches, unconfirmed } = libraryMatches(context.entries, files);
  const reasons = new Map();
  for (const [relative, file] of Object.entries(files))
    reasons.set(relative, reasonFor(relative, file, { ...context, matches, unconfirmed, loose }));
  return reasons;
}

const counted = (number) => number.toLocaleString("en-US");

// The log's lines: how many files stay, then one line for each reason with
// its count, most first.
export function summary(reasons) {
  const counts = new Map();
  for (const { key } of reasons.values()) counts.set(key, (counts.get(key) ?? 0) + 1);
  const lines = [...counts.entries()]
    .sort((left, right) => right[1] - left[1])
    .map(([key, count]) => `  ${counted(count)}: ${REASONS[key]}`);
  return [`Kept ${counted(reasons.size)} audio ${reasons.size === 1 ? "file" : "files"} in slskd's downloads folder:`, ...lines];
}

// Debug lines: one per folder whose files all stay for the same reason, and
// one per file otherwise.
export function details(reasons) {
  const folders = new Map();
  for (const [relative, reason] of reasons) {
    const folder = path.dirname(relative);
    const list = folders.get(folder);
    if (list) list.push([relative, reason]);
    else folders.set(folder, [[relative, reason]]);
  }
  const lines = [];
  for (const [folder, list] of [...folders].sort(([left], [right]) => left.localeCompare(right))) {
    const [first] = list;
    if (list.length > 1 && list.every(([, reason]) => reason.detail === first[1].detail)) {
      lines.push(`Kept ${folder}/ (${list.length} files): ${first[1].detail}`);
      continue;
    }
    for (const [relative, reason] of list) lines.push(`Kept ${relative}: ${reason.detail}`);
  }
  return lines;
}

// Which of Aurral's tracks a run from an album, artist, or track menu covers.
import { core, normal } from "./match.js";

const same = (left, right) => Boolean(normal(left)) && normal(left) === normal(right);
const ids = (...values) => new Set(values.map((value) => String(value ?? "").trim()).filter(Boolean));

function albumMatches(album, job) {
  const mbids = ids(album.releaseGroupMbid, album.mbid);
  if (mbids.size && (mbids.has(job.albumMbid) || mbids.has(job.releaseMbid))) return true;
  return same(job.artistName, album.artist) && core(job.albumName) === core(album.title) && Boolean(core(album.title));
}

// Answers { name, matches(job), albumIds } for an action's input.
export function scopeOf(target, input) {
  if (target === "album") {
    const album = input.album ?? {};
    return {
      name: `${album.artist ?? "Unknown artist"} - ${album.title ?? "Unknown album"}`,
      matches: (job) => albumMatches(album, job),
    };
  }
  if (target === "artist") {
    const artist = input.artist ?? {};
    return {
      name: artist.name ?? "this artist",
      matches: (job) =>
        (Boolean(artist.mbid) && job.artistMbid === artist.mbid) || same(job.artistName, artist.name),
    };
  }
  const tracks = input.tracks ?? [];
  return {
    name: tracks.length === 1 ? `${tracks[0].artist} - ${tracks[0].title}` : `${tracks.length} tracks`,
    matches: (job) =>
      tracks.some(
        (track) =>
          (Boolean(track.mbid) && job.trackMbid === track.mbid) ||
          (same(job.trackName, track.title) &&
            same(job.artistName, track.artist) &&
            (!track.album || !job.albumName || core(job.albumName) === core(track.album))),
      ),
  };
}

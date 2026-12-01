import { warn } from "./log.js";

// Aurral allows 5,000 API calls per 15 minutes from one address, shared with
// anything else that reaches it from there. The plugin keeps to a fraction.
const WINDOW_MS = 15 * 60_000;
const MY_LIMIT = 1500;
const recent = [];
export const usage = { calls: 0, waitedMs: 0 };

async function pace() {
  const now = Date.now();
  while (recent.length && recent[0] <= now - WINDOW_MS) recent.shift();
  if (recent.length >= MY_LIMIT) {
    const wait = recent[0] + WINDOW_MS - now;
    usage.waitedMs += wait;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  recent.push(Date.now());
  usage.calls += 1;
}

// How many calls the plugin can make now without waiting.
export function callsLeft() {
  const now = Date.now();
  while (recent.length && recent[0] <= now - WINDOW_MS) recent.shift();
  return MY_LIMIT - recent.length;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The parts of Aurral's API the plugin uses. The key acts as an admin.
export function aurral(api) {
  if (!api?.url || !api?.key)
    throw new Error(
      "Turn on API access on the plugin's page. The plugin works through Aurral's API.",
    );
  const base = api.url.replace(/\/+$/, "");
  async function call(path, body, method = body ? "POST" : "GET", attempt = 0) {
    await pace();
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { "X-Api-Key": api.key, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
      // A big Library's job list takes Aurral a while to build and send.
      signal: AbortSignal.timeout(120_000),
    });
    // Too many calls from this address, maybe not all the plugin's: wait as told.
    if (response.status === 429 && attempt < 2) {
      const wait = Math.min(Number(response.headers.get("retry-after")) || 30, 120) * 1000;
      warn(`Aurral asked the plugin to slow down; waiting ${Math.round(wait / 1000)}s`);
      usage.waitedMs += wait;
      await sleep(wait);
      return call(path, body, method, attempt + 1);
    }
    let answer = null;
    let unreadable = null;
    try {
      answer = await response.json();
    } catch (error) {
      unreadable = error;
    }
    // An answer that started but couldn't be read, like one cut off by the
    // time limit, is a failure, not an empty answer.
    if (response.ok && unreadable)
      throw new Error(`Couldn't read Aurral's answer to ${method} ${path}: ${unreadable.message}`);
    if (!response.ok)
      throw new Error(
        `Aurral answered ${response.status} to ${method} ${path}${answer?.error ? `: ${answer.message || answer.error}` : ""}`,
      );
    return answer;
  }
  return {
    // A GET of any other part of the API, like the Library's tracks.
    read: (path) => call(path),
    jobs: (status) => call(status ? `/playlists/jobs?status=${status}` : "/playlists/jobs"),
    jobFiles: async (id) => (await call(`/playlists/jobs/${encodeURIComponent(id)}/files`)).paths,
    retry: (id) => call(`/playlists/jobs/${encodeURIComponent(id)}/retry`, {}),
    cancel: (id) => call(`/playlists/jobs/${encodeURIComponent(id)}/cancel`, {}),
    worker: () => call("/playlists/worker/settings"),
    pause: (paused) => call("/playlists/worker/settings", { paused }, "PUT"),
    settings: () => call("/settings"),
    // Saves some of this plugin's own settings; Aurral keeps the others.
    saveOwnSettings: (id, settings) =>
      call(`/plugins/${encodeURIComponent(id)}`, { settings }, "PUT"),
    // Library album IDs by MusicBrainz release group or release, for album scans.
    async albumIds(mbids) {
      const wanted = [...new Set(mbids.filter(Boolean))];
      const ids = new Map();
      for (let start = 0; start < wanted.length; start += 100) {
        const found = await call("/library/albums/lookup/batch", {
          mbids: wanted.slice(start, start + 100),
        });
        for (const [mbid, album] of Object.entries(found || {}))
          if (album?.libraryAlbumId) ids.set(mbid, Number(album.libraryAlbumId));
      }
      return ids;
    },
    // Queues a Library scan: `{albumId}` rescans only the folders holding that
    // album's files, `{}` the whole Library, reading only changed files.
    // Answers the scan's job, or null when Aurral has no files for the album.
    async scan(scope = {}) {
      try {
        return (await call("/library/refresh", scope)).jobId;
      } catch (error) {
        if (scope.albumId && /answered 404/.test(error.message)) return null;
        throw error;
      }
    },
    // Waits up to `waitMs` for every scan in `jobIds`; true when all finished.
    async scanned(jobIds, waitMs) {
      const left = new Set(jobIds);
      const until = Date.now() + waitMs;
      while (left.size && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        for (const jobId of left) {
          const { status, error } = await call(`/library/refresh/${encodeURIComponent(jobId)}`);
          if (status === "completed") left.delete(jobId);
          else if (status === "failed") throw new Error(`Aurral's Library scan failed: ${error}`);
        }
      }
      return left.size === 0;
    },
  };
}

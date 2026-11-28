# Downloads Cleaner

An [Aurral](https://github.com/lklynet/aurral) plugin that fills missing and cutoff-unmet tracks from the files already in slskd's downloads folder, and cleans the folder up once Aurral has them.

slskd keeps every finished download, including ones Aurral never filed because of a crash, a folder it couldn't create, or a file it turned down. Asking for a track again downloads it again, often from the same people, and slskd saves each new copy under a numbered name:

```
01 - Artist - Song.flac
01 - Artist - Song_639012345678901234.flac
01 - Artist - Song_639012345678909999.flac
```

The plugin downloads nothing. It matches the files in the folder against Aurral's missing and cutoff-unmet tracks, and hands Aurral the ones it can use.

## How it looks

These screenshots come from a demo Aurral with made-up artists. The Library has *Glass Harbor* as 128 kbps MP3s, and *Northern Lights* with one of its four tracks. slskd's folder has better copies from earlier downloads, some of them twice.

Aurral's own lists show what's missing and what's below the quality cutoff:

![Aurral's Missing list: three tracks of Northern Lights](docs/screenshots/missing-before.jpg)

![Aurral's Cutoff unmet list: four MP3 128 tracks of Glass Harbor](docs/screenshots/cutoff-before.jpg)

On the plugin's page, **Test** finds slskd's folder by itself and says what the files there can fill:

![The plugin's settings after Test: the folder filled in as /downloads, and "They fill 3 missing and 4 cutoff-unmet tracks of Mira Vale - Glass Harbor; The Lantern Society - Northern Lights"](docs/screenshots/test.jpg)

It runs every hour. To run it now, open any album's menu:

![An album's menu with Fill Library from slskd downloads and Fill album from slskd downloads](docs/screenshots/album-menu.jpg)

When it's done, Aurral says what it filled, and the album has all its tracks:

![The finished message over Northern Lights, now with 4 tracks](docs/screenshots/filled.jpg)

Both lists are empty, and nothing was downloaded again:

![Aurral's Missing list, empty](docs/screenshots/missing-after.jpg)

![Aurral's Cutoff unmet list, empty](docs/screenshots/cutoff-after.jpg)

Aurral's log shows each step, under `plugin:downloads-cleaner`:

```
Paused Aurral's downloads
Put quietlistener/Mira Vale - Glass Harbor (2023) [FLAC]/01 - Low Tide.flac in the Library for upgrade track Mira Vale - Low Tide
Put vinylghost/The Lantern Society - Northern Lights/02 - Aurora Road.flac in the Library for missing track The Lantern Society - Aurora Road
...
Aurral took quietlistener/Mira Vale - Glass Harbor (2023) [FLAC]/02 - Paper Boats_639012345678909871.flac for Mira Vale - Paper Boats
Deleted the old Library file /music/Mira Vale/Glass Harbor/02 - Paper Boats.mp3 for Mira Vale - Paper Boats, replaced by 02 - Paper Boats.flac
Deleted quietlistener/Mira Vale - Glass Harbor (2023) [FLAC]/02 - Paper Boats.flac (250 KB)
Deleted quietlistener/Mira Vale - Glass Harbor (2023) [FLAC]/02 - Paper Boats_639012345678901234.flac (250 KB)
Deleted quietlistener/Mira Vale - Glass Harbor (2023) [FLAC]/02 - Paper Boats_639012345678909871.flac (250 KB)
Freed 750 KB from 3 files in slskd's downloads
...
Deleted quietlistener/Mira Vale - Glass Harbor (2023) [FLAC]/cover.jpg, left beside the audio
Removed the emptied folder quietlistener/Mira Vale - Glass Harbor (2023) [FLAC]
Resumed Aurral's downloads
Run took 64s (folder: 12 files, 0 read 0.0s, earlier files 0.0s, plan 0.0s, placing 7 0.4s, upgrade scan 3.1s, waiting for Aurral 60.5s) and 66 calls to Aurral
```

## Install

Needs an Aurral with plugins, currently nightly.

1. In **Settings > Plugins**, paste `https://github.com/justgitready/aurral-downloads-cleaner` under **Install from a link**.
2. Open **Downloads Cleaner**. Leave **slskd downloads folder (found automatically)** empty: the plugin asks slskd where it saves finished downloads, the way Aurral does, and turns that into a path Aurral sees with your slskd mappings in **Settings > Downloads > Remote path mappings**. It fills the field in on **Test** or its first run, and you can change it there. Empty the field to have it look again. Aurral needs to read the folder, and to write to it for **Delete used files and duplicates**.
   - If Test can't find the folder, or you want another one, enter it as Aurral sees it. In Docker, that's the path inside Aurral's container, like `/downloads/slskd`.
   - slskd only reports its folder to an API key with the administrator role, the same as Aurral's own storage check needs.
   - Mappings set with Aurral's `PATH_MAPPINGS` environment variable aren't visible to the plugin. Add them in **Remote path mappings**, or enter the folder.
3. Leave **API access** on. The plugin reads Aurral's missing and cutoff-unmet tracks, pauses downloads, and starts Library scans through Aurral's API.
4. Select **Test**. It fills in the folder if the field is empty, and shows the folder it uses, how many audio files are in it, and which albums' tracks they can fill.
5. Turn the plugin on. It then runs every hour, or whenever you start it from a menu. See [Run it now](#run-it-now).

## Use

The plugin runs every hour once it's on. You can also start it yourself.

### Run it now

Admins get four items in Library menus:

| Item | Menu | Fills |
|---|---|---|
| **Fill Library from slskd downloads** | Any album | Every missing and cutoff-unmet track, as the hourly run does, without waiting for it. Which album you open it from doesn't matter: Aurral has no other menu for plugins to use. |
| **Fill album from slskd downloads** | An album | That album's tracks |
| **Fill artist from slskd downloads** | An artist | That artist's tracks |
| **Fill tracks from slskd downloads** | A track, or several selected | Those tracks |

All of them search the whole slskd downloads folder, wherever slskd saved the files. They run in the background, and Aurral shows what they did when they finish, like "Put files from slskd's downloads folder in the Library for 2 missing tracks of Artist A - Album X." **Test** names the albums the folder can fill, so you know where it's worth running. A run started while another is going waits for it.

### What a run does

The plugin reads each file's tags once, about 700 files a second, and keeps what it learns in its data folder. After that, a run only reads new or changed files: checking 30,000 files takes a few seconds. A run that finds nothing to fill makes two calls to Aurral's API.

Each run, it:

1. Matches the folder's files to Aurral's tracks by title and artist, or MusicBrainz recording, on the same album and within 10 seconds of the track's length. Files without tags are matched by their names, like `Artist - Album (2020)/01 - Song.flac`.
   - **Missing**: Library tracks that failed to download or are still waiting.
   - **Cutoff unmet**: Library tracks below your quality profile's cutoff, matched only to files your profile ranks higher than the track's current file. A track whose current quality Aurral couldn't read is left alone, since no file can be shown to be better.
2. Pauses Aurral's downloads, so nothing changes while it works, and checks that each track is still missing or cutoff-unmet.
3. Puts each file in the Library:
   - A missing track's file goes where Aurral looks for the track before it downloads, `Artist/Album/02 - Song.flac`. The plugin then retries the track, and Aurral uses the file instead of downloading it.
   - A cutoff-unmet track's file replaces the old one under the same name, with its own extension. The old file waits in the plugin's data folder.
4. Has Aurral rescan only the album folders it changed, so Aurral reads the new files without walking the whole Library. More than five albums, or an album Aurral can't find by its MusicBrainz ID, get one whole-Library scan instead, which still re-reads only changed files. When Aurral doesn't see an upgrade as better, the plugin puts the old file back, and doesn't offer that file for that track again.
5. Resumes downloads, unless they were paused before it started.

Aurral takes the missing tracks' files as its downloads pick the retried tracks up again. The next run sees which it took, from the job list it reads anyway, and cleans up then. A menu run waits up to a minute, to say what Aurral took.

Each file placed costs about one call to Aurral's API, to retry its track. The plugin keeps to 1,500 calls in any 15 minutes, under a third of what Aurral allows, and places at most 1,000 files a run.

If a run stops halfway, the next one resumes downloads first. Turn on **Don't pause downloads** to leave them running.

The plugin only fills tracks in your Library, not flow tracks.

### Delete used files and duplicates

Off at first. Turn it on to delete files once Aurral has taken a track from the folder, which the plugin checks in Aurral's own list. It then deletes:

- the file Aurral used
- slskd's numbered copies of it in the same folder
- the same track on the same album from other downloads, unless your profile ranks it higher

A folder left with no audio is removed too, along with covers, playlists, logs, and text files slskd downloaded beside the audio. Other files, like another track of the same album, stay. Nothing is deleted while Aurral hasn't taken a file, or after it turns one down.

Turn on **Dry run** to see which files would fill which tracks. It logs them under `plugin:downloads-cleaner` in Aurral's log and changes nothing.

To update, select **Update** on the plugin's page. Aurral downloads the latest release again.

## Privacy

The plugin reads the slskd downloads folder, writes to the Library folder, and talks only to your Aurral.

## License

MIT. The bundled tag reader in `vendor` is LGPL. See `vendor/NOTICE.md`.

## Development

Aurral installs no npm packages, so the tag reader is bundled into `vendor/taglib.js` and committed. To rebuild it, for example after changing the `node-taglib-sharp` version in `package.json`:

```sh
pnpm install
pnpm build
```

Publish a GitHub release for each new `version` in `manifest.json`. Aurral installs and updates from the latest release.

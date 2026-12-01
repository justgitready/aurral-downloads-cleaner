# Downloads Cleaner: notes for agents

## Punctuation

Every message the plugin writes is a full sentence with proper punctuation, the way the user asked:

- Log lines start with a capital letter and end with a period. A line that introduces a list after it ends with a colon instead. `lib/log.js` adds a missing period: write log lines through `log()`, `warn()`, `say()`, or the debug helpers in `index.js`, never `console.log` directly.
- Reasons, settings help in `manifest.json`, Test and menu messages, and the README are punctuated the same way: capitals, commas, semicolons between clauses that stand alone, and a closing period.
- Don't put punctuation inside a quoted file name or path, and add none to `kept-files.txt`, which is for scripts: `## <tag>: <reason> (<count>)` headers, then bare full paths, one a line.

## Kept-files listing

The reasons a file stays are in `REASONS` in `lib/explain.js`, each with a tag like `other-album`. Scripts select by tag in `kept-files.txt` in the plugin's data folder, so never rename a tag. Change only the wording. Full paths go only in that file. The Debug log lists each file by its path in slskd's folder, under its reason's header, for people to read.

Debug logging writes a line for every file left in slskd's folder on every run. Keep the warning that tells users to turn it off once they've looked.

## Tests

The live tests are in the sandbox's `aurral-test-server/tests/`, not in this repo. Add a new check to the test that already sets up the same thing, not a new file.

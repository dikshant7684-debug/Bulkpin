# PINWEST

**Bulk image downloader for Pinterest and image-bearing websites.** PINWEST provides a command-line interface and a browser-based interface, with support for Pinterest pins, search results, boards, profiles, and direct website URLs.

## Features

- Download images from Pinterest pins (including related pins), search results, boards, and profiles.
- Extract images from a regular website URL.
- Use the CLI or a local browser UI to scan, preview, select, and download images.
- Filter images by file size and limit concurrent downloads.
- Skip previously downloaded and duplicate images using a persistent index and optional perceptual hashing.
- Save run metadata and reports for Pinterest downloads.
- Deploy the browser UI to Vercel; serverless downloads are returned as ZIP files.

## Requirements

- Node.js 18 or newer
- npm (included with Node.js)

## Install

Clone the repository, then run it directly; no mandatory third-party packages are required.

```sh
git clone https://github.com/dikshant7684-debug/Bulkpin.git
cd Bulkpin
```

Install the optional dependency to enable perceptual hashing for JPEG images:

```sh
npm install
```

Without `jpeg-js`, the downloader continues without that JPEG hashing capability.

## Command-line usage

Start the CLI and paste a URL when prompted:

```sh
npm start
```

Or pass a URL directly:

```sh
node download.js "https://www.pinterest.com/pin/123456789/"
```

Examples for other Pinterest URLs and a regular website:

```sh
node download.js "https://www.pinterest.com/search/pins/?q=landscape"
node download.js "https://www.pinterest.com/username/board-name/"
node download.js "https://example.com/gallery/" --website
```

The CLI detects Pinterest URLs automatically. The `--website` option forces generic website image extraction. Press `q`, `s`, or `Ctrl+C` to request a graceful stop during a run.

### CLI options

| Option | Description |
| --- | --- |
| `--mode <mode>` | Override detected Pinterest mode. Supported values include `pin`, `pin-related`, `search`, `board`, and `profile`. |
| `--concurrency <n>` | Maximum concurrent downloads (default: `8`). |
| `--max-pages <n>` | Maximum Pinterest pages to inspect (default: `40`). |
| `--max-scrolls <n>` | Maximum scrolls while collecting results (default: `25`). |
| `--timeout <ms>` | Request timeout in milliseconds (default: `30000`). |
| `--retries <n>` | Number of request retries (default: `3`). |
| `--cookies <file>` | Import cookies from a file for Pinterest requests. |
| `--min-kb <n>` | Skip images smaller than this size in KB. |
| `--max-kb <n>` | Skip images larger than this size in KB; `0` disables the limit. |
| `--no-phash` | Disable perceptual-hash duplicate detection. |
| `--phash-threshold <n>` | Set the perceptual-hash distance threshold. |
| `--out-dir <path>` | Set the output directory for Pinterest downloads. |
| `--all-boards` | Include all boards when processing a profile. |
| `--no-color` | Disable colored CLI output. |
| `--debug` | Print additional diagnostic messages. |
| `-y`, `--yes` | Skip interactive confirmation prompts where supported. |
| `--website` | Use generic website image extraction. |

## Browser interface

Run the local web server:

```sh
npm run web
```

Open `http://localhost:8080` in a browser. The server binds to `0.0.0.0` by default; configure the port with `PORT` and the bind address with `HOST` if needed.

In the UI, enter a URL and scan it, select the images you want, then start the download. The local server saves files to disk and provides job progress and a stop action.

## Output

- Pinterest CLI and local web downloads are saved under `Downloads/Pinterest/` by default. Each run creates a subdirectory based on the pin, search, board, or profile.
- Website-mode CLI downloads are saved under `images/` in a subdirectory based on the URL.
- Pinterest runs write `metadata.json` and `report.json`. A local deduplication index is stored under the Pinterest downloads directory.
- On Vercel, downloads are packaged into a ZIP and streamed to the browser; the serverless runtime does not retain downloaded files between requests.

Use `--out-dir <path>` to choose a different Pinterest CLI output directory.

## Deploy to Vercel

Import the repository into Vercel and deploy it with the included `vercel.json`. The `api/scan.js` and `api/download.js` functions provide scanning and ZIP downloads. Vercel's stateless, read-only runtime behaves differently from the local server: it does not provide persistent job tracking or disk-backed downloads, and ZIP downloads are held in memory for the request.

## Tests

Run the included stop-control checks with Node.js:

```sh
node test-stop.js
node test-stop-downloader.js
```

## Notes

Pinterest extraction depends on the site's pages and endpoints and may need updates if Pinterest changes them. Only download content you have permission to use, and follow the source site's terms and applicable laws.

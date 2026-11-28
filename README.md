# Stalker

A YouTube live stream recorder.

It periodically checks the YouTube channels listed in `channels.txt` and starts recording when a channel is live.

**Only** works for **livestreams**. It does not support newly uploaded videos, Shorts, or premiere content.

## Requirements

- Node.js and npm
- Python 3 with `yt-dlp` (`python3 -m yt_dlp`)
- `ffmpeg` available in `PATH`

Install the Node.js dependencies:

```bash
npm install
```

Install yt-dlp if it is not already available:

```bash
python3 -m pip install yt-dlp
```

## Usage

Start the recorder:

```bash
npm run stalker
```

For verbose console logging:

```bash
node Stalker.js --verbose
```

The web dashboard and API are available at:

- Dashboard: `http://localhost:3001`
- API data: `http://localhost:3001/api/data`

## Channel configuration

Create a `channels.txt` file in the project root. Add one YouTube channel URL per line.

Example:

```text
https://www.youtube.com/@ExampleChannel
https://www.youtube.com/channel/UCBNu... !
```

Append `!` to a URL to mark it as high priority:

```text
https://www.youtube.com/@ChannelName !
```

Comments beginning with `//` are ignored. The channel list is checked every five seconds, so entries can be added, removed, or priority-changed while Stalker is running.

## Cookies

Cookie files are optional, but can help with age restrictions or membership-only streams.

- `cookie.txt` — raw cookie text used for high-priority channels with the YouTube and ytdl-core requests.
- `bot_cookie.txt` — raw cookie text used for low-priority channels.
- `netscape_cookies.txt` — Netscape-format cookie file passed to `yt-dlp` for high-priority channels.
- `bot_netscape_cookies.txt` — Netscape-format cookie file passed to `yt-dlp` for low-priority channels.
- `cookied.txt` — temporary file name used by an unfinished downloader option; it is not required by the current default setup.

Export cookies from your browser using a Netscape cookie export extension or tool. Keep cookie files private and do not commit them to source control.

For a channel without an explicit cookie file, Stalker uses a generated placeholder consent cookie or the configured bot cookie. High-priority channels require an active `cookie.txt` for member-only content checks.

## Directory structure

```text
Stalker/
├── Stalker.js                 # Main recorder application
├── index.html                 # Web dashboard
├── channels.txt               # Channels and priority settings
├── cookie.txt                 # Optional high-priority raw cookies
├── bot_cookie.txt             # Optional low-priority raw cookies
├── netscape_cookies.txt       # Optional high-priority yt-dlp cookies
├── bot_netscape_cookies.txt   # Optional low-priority yt-dlp cookies
├── modules/
│   ├── awesomeCrawler.js
│   └── returnLatestComVid.js
├── logs/                      # Runtime logs
└── vods/
    ├── high/
    │   └── <channel>/
    │       ├── recorded/      # In-progress raw recordings
    │       └── defect/        # Recordings that failed correction
    └── low/
        └── <channel>/
            ├── recorded/
            └── defect/
```

Raw recordings are corrected with `ffmpeg` and moved from `recorded/` into the channel directory. Low-priority VODs are retained for approximately three months and high-priority VODs for approximately six months. The oldest low-priority recordings are removed first if disk space falls below 10 GB.

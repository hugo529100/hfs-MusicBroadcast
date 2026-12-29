
<img width="1080" height="2400" alt="646878986-d9fbb73a-6897-4e5b-b9c0-9be36a983a9d" src="https://github.com/user-attachments/assets/68733845-137e-4b4e-ac5d-ca09b571b672" />





# MusicBroadcast DLNA / Cast Guide

MusicBroadcast normally broadcasts a looping local playlist to every HFS page that is set to **ONLINE**. In addition, it can expose HFS as a **DLNA/UPnP audio renderer** so LAN control points such as QQ Music (QPlay), NetEase Cloud Music, Kugou and other DLNA senders can discover it and cast audio to it.

All ONLINE pages play the cast in sync. When the cast finishes, HFS resumes the original Broadcast playlist at its own continuing timeline. Video URLs are accepted for audio extraction only; HFS never displays cast video.

- Plugin version: **3.3**
- Repository: `hugo529100/hfs-MusicBroadcast`
- Required HFS API: **8.87**

## Quick Start

1. Keep HFS running. The sender device and HFS must be on the same LAN / subnet.
2. Open the sender's Cast, DLNA or Screen Projection device list.
3. Select the configured DLNA device name. The default is `AudioLab-Borcast`.
4. Cast a song or a media URL.
5. The MusicBroadcast panel changes from **ONLINE** to **BROADCAST** and shows `Casting: <title>`.
6. Every ONLINE page plays the cast. When it ends, the original Broadcast playlist resumes.

No manual approval or extra button is required. The most recent cast wins.

## Configuration

| Setting | Default | Description |
|---|---:|---|
| Music Folder (Local Path) | empty | Local folder containing the Broadcast music files |
| FFmpeg Path | empty | `ffmpeg` executable; empty means system PATH |
| Signal Port | `8123` | Legacy WebSocket signal port |
| Audio Sync Delay (ms) | `20` | Initial scheduling delay for page playback |
| Debug Mode | off | Enables `[Music]` / cast logging and `storage/cast-debug.log` |
| Enable DLNA Cast Receiver | on | Starts the DLNA/UPnP renderer |
| DLNA Device Name | `AudioLab-Borcast` | Friendly name shown in sender lists; short ASCII names work best |
| DLNA Control Port | `8124` | HTTP port for device description, SOAP control and GENA |
| Cast Idle Timeout (seconds) | `120` | Fallback idle timeout for an already-ended cast; normal end-of-cast resume uses a fixed 15-second grace |

DLNA uses the HFS `ffmpeg.exe` / `ffprobe.exe` installation when available. Directly playable audio is served through a shared cache; unsupported formats fall back to 320 kbps MP3.

## Renderer Profile

- Device type: `MediaRenderer:1`
- DLNA document: `DMR-1.50`
- Capability: `X_DLNACAP=audio-only`
- Friendly name: exactly the configured `DLNA Device Name`; no automatic `Speaker` suffix
- `modelDescription`: `HFS Audio-only DLNA Speaker`
- Speaker icon: `/~/plugins/music-broadcast/dlna/icon.png`
- `ConnectionManager.GetProtocolInfo` advertises audio formats only and never `video/*`
- The renderer does **not** render pictures. A video URL is used only to extract its audio track.
- Bilibili and similar apps may stop local video when their own cast button is used. HFS can still play the audio extracted from the video URL; it cannot force the app to keep its local video.

### Audio Handling

- MP3, FLAC, WAV, AAC, M4A, Ogg and other browser-playable audio use the original bytes through a shared cache.
- Unsupported formats are transcoded to 320 kbps MP3.
- Only one upstream download and one temporary file exist per cast.
- Every page reads the same `/cast/<id>.mp3` file instead of contacting the CDN separately.
- QQ, NetEase and Kugou CDN requests include the appropriate User-Agent, Referer and Origin headers.
- HTTP Range is supported for static and growing cast files.
- A source preview/DRM file remains limited by the source. HFS reports the actual duration after local probing and marks a short file with `preview: true`.

## DLNA / UPnP Compatibility

Supported AVTransport actions:

- `SetAVTransportURI`
- `SetNextAVTransportURI`
- `Play`
- `Pause`
- `Stop`
- `Seek` (`REL_TIME` / `ABS_TIME`)
- `GetTransportInfo`
- `GetPositionInfo`
- `GetMediaInfo`
- `GetTransportSettings`
- `GetDeviceCapabilities`

Supported RenderingControl actions:

- `GetVolume`
- `SetVolume`
- `GetMute`
- `SetMute`

Additional behavior:

- GENA `SUBSCRIBE` / `NOTIFY` is implemented for AVTransport and RenderingControl.
- `LastChange` is sent separately for the two services.
- QPlay capability is advertised with `QPlay:2`.
- `SetNextAVTransportURI` supports pre-queued next tracks.
- QPlay-only queue instructions such as `qplay://` and `SetTracksInfo` are not implemented.

### Sender Notes

| Sender | Protocol | Notes |
|---|---|---|
| NetEase Cloud Music | DLNA | Enable DLNA in the app. It can send the next track after `GetPositionInfo` / `STOPPED`. |
| QQ Music | QPlay | Uses the QPlay tag, GENA and `SetNextAVTransportURI`. QQ may filter renderers on the same IP; cast from a phone on another LAN IP. |
| Kugou | DLNA | Standard DMR; CDN URLs are fetched and, when needed, transcoded by HFS. |
| Kuwo / Migu / Ximalaya | DLNA or system casting | Check whether the app exposes a DLNA target. |
| Apple Music / Spotify | AirPlay / Spotify Connect | Not native protocols. Use AirPlayBridge / AirConnect for AirPlay; Spotify Connect is not supported. |
| YouTube / Netflix / Bilibili | Google Cast / AirPlay / DRM | Native cast is not supported. HFS does not implement Google Cast, and DRM content cannot be extracted. |

## Cast Lifecycle

### Starting a Cast

1. A controller sends `SetAVTransportURI` and `Play`.
2. HFS probes the media with `ffprobe`.
3. Direct audio starts a shared growing cache. Unsupported audio/video is transcoded to MP3.
4. The first 32 KB is enough to begin playback; pages do not wait for a full download.
5. A `sqInit` event switches every ONLINE page to the cast audio. The panel shows **BROADCAST**.

### Track End / Next Track

- If `SetNextAVTransportURI` queued a next track, HFS starts it automatically and remains in BROADCAST.
- If no next track exists, HFS waits **15 seconds** after the end before resuming the original playlist.
- With a normal connected controller, a quick `SetURI + Play` for the next song resumes the same cast session.
- `Cast Queue` history is retained for **10 minutes** after a cast ends, so quick recasting does not rebuild the list from scratch.
- Only configuration changes or HFS unload clear the queue immediately. Manual end and normal end retain history.

### Controller Closed / Stop / GENA Lost

For a finite song that is still playing:

- Closing the phone app, sending `Stop`, or losing the GENA subscription does **not** immediately switch back to the original playlist.
- HFS marks the controller as lost and lets the current cast song finish naturally.
- When the song ends, HFS resumes the original Broadcast playlist at its continuing timeline.
- A later `SetURI`, `Play`, `Pause` or `Seek` clears the controller-lost flag and continues the cast normally.

If the cast has already ended, or the cast is paused/live, controller loss may resume the original playlist earlier because there is no finite playing track left to finish.

Manual `GET /~/api/music/control?action=endCast` (or the equivalent admin action) still ends a cast immediately.

### Pause / Resume

- `Pause` suspends the cast and returns to the original playlist immediately.
- The suspended cast is preserved for up to 30 minutes.
- `Play` restores the same paused cast at its paused position.
- Resume can take up to 30 minutes even while the original playlist is playing in the meantime.

### Original Playlist Timeline

While a cast is active, the original playlist continues to advance on its own timeline:

- HFS remembers the original track index, position, timestamp and broadcasting state.
- On resume it adds the elapsed cast time, advances across track durations when necessary, and resumes the correct track at the correct second.
- It does not restart at track 1 or at 0 seconds.

## Cast Queue

While casting, the lower half of the panel switches from `Playlist` to `Cast Queue`.

- Queue statuses: `playing`, `next`, `played`, `failed`.
- Titles, artists and durations come from DLNA metadata or AirPlay ICY metadata.
- Both Playlist and Cast Queue are displayed **newest at the top**, while their original numbering is preserved.
- The list scrolls and auto-follows the current playing item.
- **DLNA Cast Queue limit: 50 entries.**
- **AirPlay history limit: 30 entries.**
- When a limit is reached, the oldest played entries are removed first. The current playing entry is protected.

Standard DLNA sends only the current and next track, not an application's entire future queue. The queue therefore shows received, current, next and recent history, not a complete future playlist.

## UI Behavior

- ONLINE / OFFLINE is a large full-width toggle; the label font is 56 px on desktop and 52 px on narrow screens.
- The signal marker is slightly right-aligned; its tooltip contains latency and audio-owner information.
- Playlist and Cast Queue are reversed with the newest item at the top.
- Width **<= 768 px**: the panel is full screen and resize dragging is disabled.
- Wider landscape layouts keep the left-edge drag handle for width adjustment.
- Wide-layout divider: faint contrast while idle, text color only on hover or while dragging.
- Wide-layout playlist rows are compact, with reduced left padding and smaller gaps.
- MusicBroadcast and Notes share the right-side area: opening one closes the other.
- Panel open/closed state is stored in `localStorage` under `music_panelShow`.
- On mobile, a refresh may leave audio paused because of browser autoplay rules. The first pointer/touch gesture claims audio ownership, resumes/unlocks audio, and seeks to the current server position.
- Seek uses per-operation tokens. Rapid forward/back seeks invalidate old callbacks and the final seek still resumes playback.
- Seeking a growing cache waits for caching to complete if the final position is not yet available.
- Actual duration is updated with local `ffprobe`; preview files can be marked `preview: true`.

## Multi-Tab Audio Ownership

Within one browser, only one tab outputs audio:

- `localStorage` key `music-broadcast-audio-owner-v1` stores the owner lock.
- `BroadcastChannel('music-broadcast-tabs')` sends owner and release messages.
- Other tabs stay Online, render state and track names, but do not open audio transfers.
- A heartbeat and stale-lock check allow another tab to take over after the owner closes.
- The tooltip reports `Audio: this tab` or `Audio: another tab`.

## Musicplayer Exclusion

MusicBroadcast and Musicplayer coordinate through browser events and storage:

- When Musicplayer starts audio, it writes `music-player-playing=1` and dispatches `hfs:musicplayer-state`.
- MusicBroadcast then switches OFFLINE, stops page audio and polling, and releases audio ownership.
- Switching MusicBroadcast ONLINE dispatches `hfs:musicbroadcast-state` and pauses Musicplayer.
- Musicplayer does not auto-resume when Broadcast goes offline.
- Cross-tab coordination uses `storage` events on `music-player-playing` and `music-keep-alive`.
- No server-side coordinator or WebSocket is required.

## Audio Bandwidth and Preload

- Native `/audio/<file>` supports HTTP `Range` / `206`.
- The page audio element uses `preload="metadata"` instead of `preload="auto"`, avoiding an early full-track download.
- One browser still has only one audio owner.
- Each additional device or browser needs its own audio connection; browsers do not provide multicast.
- HLS/MSE segmentation could reduce preload and support adaptive bitrate, but total bytes per listener remain roughly the same.

## Refresh / Resume

- `/status` provides the real elapsed position used for resume.
- A compact `/playlist` response can omit `elapsed`; it no longer overwrites the known resume position with 0.
- After a refresh with autoplay blocked, the first gesture seeks existing audio to the current server position before playing.
- Health checks, focus/visibility resumes and gesture resumes use the same server-position alignment.
- A single-client refresh therefore continues at the current broadcast second instead of restarting the current song from 0 or restarting the playlist.

## Low-Latency APIs

| Endpoint | Purpose |
|---|---|
| `GET /~/api/music/events?since=<rev>` | 20-second HTTP long poll for `sqInit`, state, cast and resume events |
| `GET /~/api/music/status?since=<seq>` | Status and position. Repeated sequence returns a compact unchanged payload; structural changes return the full snapshot |
| `GET /~/api/music/playlist?compact=1&since=<rev>` | Incremental playlist with `limit` / `offset` pagination support |
| `GET /~/api/music/cast/queue?since=<rev>` | Cast queue plus `max: 50` and `airplayMax: 30` |
| `GET /~/api/music/control?action=endCast` | Manual immediate end of a cast |

The page polls position/status once per second and calibrates playback when needed. Structural changes are delivered by the event channel instead of waiting for a full poll.

The optional HFS WebSocket plugin can still provide the legacy signal path. MusicBroadcast remains functional without it because the HTTP event channel is the fallback and primary state channel.

## Latency Measurement

The signal tooltip reports:

- `Station -> page`: measured from `/status` round-trip time and `serverTime`.
- `Cast -> station`: preparation time from `SetAVTransportURI` to cast start.
- `Playback lag`: difference between page audio position and server position.
- `Total`: station-to-page plus cast preparation when a cast is active.
- `Audio`: which tab owns output.
- `Preview`: short preview duration when detected.

`serverTime` also corrects the page clock offset for scheduling when the legacy WebSocket NTP path is unavailable.

## Musicplayer Integration with 3D Surround / Exciter Slots

Hosts and companion plugins can mount controls into the MusicBroadcast header without changing its audio logic:

- `.music-exciter-slot`, with `data-hfs-exciter-slot="broadcast"`, sits immediately left of the close button.
- `.music-3d-slot`, with `data-hfs3d-slot="broadcast"`, sits immediately right of the exciter slot.
- Both slots use `display: contents` so they consume no layout space when empty.
- Musicplayer-Exciter can mount its control in the exciter slot while the MusicBroadcast panel is active; VU-DB-Meter can temporarily host that same control in its own toolbar.
- Musicplayer-3DSurround can mount its control in the 3D slot under the same hosting pattern.
- Empty slots are invisible when their companion plugins are inactive.
- Version 3.1 was the Broadcast/DLNA baseline; version 3.2 added the exciter slot and version 3.3 added the 3D Surround slot. Neither slot changes cast, DLNA or playback behavior.

## AirPlay / Apple Devices

HFS itself implements DLNA/UPnP, not AirPlay. AirPlay 1 can be added with an external AirConnect bridge:

```text
AirPlay sender -> AirConnect -> UPnP SetAVTransportURI -> HFS
```

- Do not run AirConnect on the same Windows host as an active HFS DLNA renderer: both use SSDP UDP 1900 and AirConnect can fail with `UPnP init failed: -121`. Run the bridge on another LAN machine.
- AirConnect can run on Windows, Linux or a Raspberry Pi. The Windows bundle is `AirConnect-Windows.zip`.
- HFS supports the growing MP3/WAV/FLAC stream from AirConnect as a live cast.
- HFS MusicBroadcast 2.19+ sends `Icy-MetaData: 1`, parses `StreamTitle`, strips ICY metadata blocks from the MP3 cache, and updates the cast title and artist.
- AirPlayBridge 1.8+ generates an AirConnect configuration with `metadata=1`; metadata requires MP3/AAC, and the bridge falls back to MP3 320 kbps when metadata is enabled.
- Every new `StreamTitle` adds an AirPlay history entry. AirPlay keeps 30 entries; DLNA keeps 50.
- AirConnect is AirPlay 1 compatible. AirPlay 2 multi-room/lossless behavior is incomplete, and video mirroring is not supported.

### AirPlay Song Metadata

HFS requires both parts:

1. AirPlayBridge must pass an AirConnect configuration with `<metadata>1</metadata>`.
2. The sender must actually provide `StreamTitle` metadata and use MP3/AAC output.

HFS then parses `StreamTitle='Artist - Title'`, removes the ICY blocks from the MP3 stream, and updates the cast title, artist, current track and queue. If either part is missing, the title remains `Streaming from AirConnect`.

## Storage Cleanup

| File | Automatic cleanup |
|---|---|
| `storage/cast/*.mp3` | Yes. Removed 30-60 seconds after a cast ends or is replaced. Orphans older than 2 hours are removed at startup and every 10 minutes. If all cast files exceed 1 GB, the oldest non-current files are removed. The current playing file is protected. |
| `storage/cast-debug.log` | Only written with Debug Mode; truncated above 2 MB |
| `storage/duration_cache.json` | Never; small duration cache |
| `storage/music_playlist.json` | Never; playlist order and current index |
| `storage/dlna-udn.txt` / `dlna-identity.json` | Never; DLNA identity. Deleting them makes controllers treat the server as a new device |
| `castTitleCache` / queue / event buffer | Memory only; cleared on HFS restart |

Storage path:

```text
C:\0THER\HFS3\plugins\MusicBroadcast\storage
```

## DLNA Identity

- Each HFS installation builds a UDN from a machine fingerprint plus a random UUID and stores it in `storage/dlna-identity.json`.
- Copying the plugin folder to another machine does not clone the old UDN; the new machine gets a new identity.
- Multiple HFS installations can use different `DLNA Device Name` values and unique UDNs and appear as separate renderers.
- Some senders cache the old renderer list; reopen the cast list or restart the sender app.

## Debugging

- Enable `Debug Mode` to write `[Music]` / `[Cast]` messages to the HFS console and `storage/cast-debug.log`.
- Debug Mode is off by default; turn it off again after troubleshooting.
- Check `/~/api/music/status` for `cast`, `isCasting`, `castLastError`, `lastDlnaRequest` and controller-loss state.
- Common checks:
  - Renderer missing: same subnet, AP isolation off, Windows Firewall allows `hfs.exe`, UDP 1900 is available for SSDP, and TCP 8124 is not occupied.
  - Renderer found but silent: inspect `cast-debug.log` for `ffmpeg failed`; the source URL may need a Referer/User-Agent or may have expired.
  - QQ cannot find the renderer: QQ may filter renderers on the same IP. Cast from a phone with a different LAN IP.
  - Cast video has no picture: this is an audio-only renderer. HFS extracts audio by design.

## Version History Summary

- 2.3: low-latency event APIs.
- 2.6: multi-tab audio ownership and latency measurement.
- 2.7: UI, reverse ordering, seek and resume work.
- 2.9: refresh resume-position correction.
- 2.12: incremental compact status.
- 2.14: storage cleanup rules.
- 2.17: metadata preload and native playlist Range efficiency.
- 2.19+: AirPlay ICY metadata parsing.
- 3.0: stopping or closing a controller lets a finite cast finish before resuming the original playlist; 15-second post-track fallback.
- 3.1: current Broadcast/DLNA baseline.
- 3.2: exciter mount slot.
- 3.3: 3D Surround mount slot.

## Limitations

- This is audio broadcasting, not screen mirroring.
- HFS does not implement Google Cast, Miracast or native AirPlay.
- A sender's local video may disappear when its own cast button hands playback to a renderer.
- Pure video with no audio track is rejected.
- Any LAN device can cast by default; there is no PIN or allowlist.
- DRM-protected sources cannot be decrypted.
- Each device needs its own audio stream even though the server-side upstream is shared.

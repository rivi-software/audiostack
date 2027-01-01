# AudioStack

A streaming stack for radio stations. Studios send audio over SRT; the server keeps every station on air, encodes it, and distributes it over Icecast-KH and HLS. A dashboard manages it all, and listener statistics go to PostHog.

- Many stations, each with its own SRT inputs and any number of streams.
- Automatic failover: when a studio goes silent or its connection drops, the next input takes over, and after that an emergency file.
- Icecast streams in MP3, AAC-LC, HE-AAC v1/v2, Opus, Ogg Vorbis and FLAC. HLS in AAC, HE-AAC, MP3 and FLAC, as one adaptive playlist per station.
- A listener limit per station, counted over Icecast and HLS together.
- An optional audio logger per station: one file per hour, uploaded to S3-compatible object storage.
- An optional connection to RadioTools per station: the recording of every aired broadcast is cut from the logger's files and added to RadioTools as its on-demand recording.
- HTTPS everywhere, with certificates that renew by themselves.
- Optional [monitoring with Datadog](#monitoring-with-datadog): the server, the containers and what every station has on air.
- A program for the studio computer, [AudioStack Link](client/README.md), that sends a sound card to the server, keeps a safety recording, and shows how well the line holds up. It comes as one installer for Windows and as a menu bar app for macOS.

It plays no music of its own. The only file it plays is the emergency file.

## How it fits together

```mermaid
flowchart LR
    studio["Studio PC<br/>AudioStack Link"] -- "SRT (UDP 9000-9019)" --> engine
    subgraph server["Server (Docker Compose)"]
        engine["engine<br/>one Liquidsoap process per station"]
        icecast["icecast<br/>Icecast-KH"]
        controller["server<br/>dashboard, API, analytics"]
        proxy["proxy<br/>Caddy, HTTPS"]
        engine -- "MP3, AAC, Opus, FLAC ..." --> icecast
        controller -- "configuration, status" --> engine
        controller -- "icecast.xml, listener lists" --> icecast
        proxy --> icecast
        proxy -- "/hls/*" --> engine
        proxy -- "port 8443" --> controller
    end
    proxy -- "HTTP and HTTPS" --> listeners["Listeners"]
    controller -- "listener sessions" --> posthog["PostHog"]
```

| Service | What it does |
| --- | --- |
| `engine` | Runs one Liquidsoap process per station: SRT in, failover, encoding, Icecast and HLS out. Checks every new configuration before it goes on air, and goes back to the previous one if the new one does not start. Serves HLS. |
| `icecast` | Icecast-KH (kh23), built from source. |
| `server` | Dashboard and API, the database, listener statistics, PostHog, alerts. |
| `proxy` | Caddy. Obtains and renews the HTTPS certificates. |
| `updater` | Checks for new versions and installs them, for the dashboard. The only service with the Docker socket. |

The engine and the controller are separate on purpose. Restarting or updating the dashboard never interrupts audio, and the engine starts its stations from its own saved state even when the controller is down.

## Install on Linux

You need a Linux server with a public address, a host name that points to it, and root access. The installer works on:

- Debian, Ubuntu and their derivatives (Linux Mint, Pop!_OS, Raspberry Pi OS, ...)
- CentOS Stream, RHEL, AlmaLinux, Rocky Linux and Oracle Linux 9 and 10, and Fedora
- Amazon Linux 2023
- openSUSE Leap and Tumbleweed, and SLES
- Arch Linux, Manjaro and EndeavourOS (this updates the whole system, as Arch does not support partial upgrades)
- Alpine Linux

On another distribution, install Docker Engine with the Compose plugin yourself and pass `--skip-docker`.

Install git with your package manager (`apt-get install git`, `dnf install git`, `zypper install git`, `pacman -S git` or `apk add git`), then:

```bash
sudo git clone https://github.com/rivi-software/audiostack.git /opt/audiostack
cd /opt/audiostack
sudo deploy/install.sh --stream-domain stream.example.com
```

The installer:

1. installs Docker Engine with the Compose plugin, from Docker's repository where Docker has one for your distribution, and from the distribution's own packages otherwise,
2. opens the ports in firewalld or ufw, if one of them is running,
3. raises the UDP buffer limits that SRT needs,
4. writes `.env` with generated secrets,
5. pulls the prebuilt images from `ghcr.io/rivi-software/audiostack` and starts everything.

The prebuilt images are for x86_64. On other machines, such as a Raspberry Pi, the installer builds the images on the server, which takes a few minutes. `--build` does that on x86_64 too, for example to run your own changes.

At the end it prints the address of the dashboard and a **first-run link**. That link carries the setup code. Open it to create the admin account. Without the code nobody can create that account, so a stranger who finds the address first cannot claim the dashboard.

Ports that must be reachable from the internet:

| Port | Use |
| --- | --- |
| 80/tcp, 443/tcp, 443/udp | Streams, over HTTP and HTTPS |
| 8443/tcp | Dashboard, while it has no host name of its own |
| 9000-9019/udp | SRT, one port per studio input |

### One host name or two

With only `STREAM_DOMAIN`, the dashboard is at `https://stream.example.com:8443`. To give it its own host name, add a DNS record and pass `--admin-domain radio-admin.example.com` (or set `ADMIN_DOMAIN` in `.env` and run `sudo docker compose up -d`).

The dashboard is never served from the same origin as the streams. That is deliberate: nothing on the public stream host can act for a logged-in operator.

### Settings

`.env` holds the configuration; [.env.example](.env.example) explains every value. After a change, run `sudo docker compose up -d`.

`TLS_MODE=internal` gives self-signed certificates, for a test without public DNS.

## Using it

### Stations

A new station starts with one SRT input, MP3 and AAC streams on Icecast, and three HLS renditions.

- **Inputs** are tried in order. The first one that is connected and sending audio is on air. Put the main studio first and a backup second. Each input has its own UDP port and passphrase; the dashboard shows the `srt://` address and offers a connection file for AudioStack Link.
- **Streams** are either an Icecast mount (`/station.mp3`) or an HLS rendition. All HLS renditions of a station share one playlist: `/hls/<station>/master.m3u8`.
- **Emergency file**: upload any common audio format. The server converts it once. Replacing it never interrupts the broadcast.
- **Silence detection**: threshold, how long silence may last, and how long audio must be back before an input returns.
- **Listener limit**: the most listeners the station takes at the same time, over all its Icecast streams and HLS together. Set it on the Streams tab; 0 means no limit. A listener who finds the station full gets `403 Station is full` from Icecast, or `503` from HLS, and can try again later. Nobody who is listening is disconnected, not even when you lower the limit. An Icecast stream can also have a limit of its own.

What a change costs:

| Change | Effect |
| --- | --- |
| Silence settings, listener limits, PostHog settings, choosing a source by hand, replacing the emergency file, logger on or off, logger storage, the RadioTools connection | Applied live. Nothing is interrupted. |
| Inputs, streams, station name, logger format, setting up or removing logger storage | That station restarts, which takes a few seconds. Other stations are not touched. |

During a restart, listeners on MP3 and AAC mounts stay connected: Icecast plays them a copy of the emergency file and moves them back when the station returns.

### Listener statistics and PostHog

The controller asks Icecast and the HLS server who is listening, every 15 seconds by default. Statistics are kept off the audio path: if the controller is down, listeners notice nothing.

PostHog is set per station: open a station and go to **Analytics**. Every station has its own host, project key and options, so each can send to its own PostHog project, or several can share one. A new station starts with PostHog off. These events are sent:

| Event | When | Notable properties |
| --- | --- | --- |
| `listener_session_started` | A listener has stayed longer than the noise threshold (5 s) | `station_slug`, `stream_name`, `protocol` (`icecast` or `hls`), `codec`, `bitrate_kbps`, `player`, `user_agent`, `$referrer` |
| `listener_session_ended` | The listener left | The same, plus `duration_seconds` |
| `listeners_snapshot` | Every 5 minutes, per stream and per station | `scope` (`stream` or `station`), `listeners` |
| `station_event` | Failover, input lost or back, silence, restart, station full, logger and RadioTools problems. Also when the engine or Icecast goes down or comes back, once per PostHog project | `type`, `level`, `message` |

Listeners are anonymous. Their id is a salted hash of address and player, and no person profiles are created. The address itself is only sent when "send IP" is on, so that PostHog can add country and city.

PostHog used to be one setting for the whole installation. An update from such a version copies that setting to every station that exists, so nothing stops sending.

Useful insights to build in PostHog: the average of `listeners` on `listeners_snapshot` over time (concurrent listeners), the sum of `duration_seconds` on `listener_session_ended` (listening hours), and unique users on `listener_session_started` broken down by `player`, `codec` or country.

### Audio logger

The logger records what a station sends out, in one file per clock hour, and uploads each finished hour to S3-compatible object storage: AWS S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO and others. It is off for a new station. Open a station and go to **Logger**:

1. Fill in the storage: endpoint (empty for AWS S3), region, bucket, access key and secret. Give the logger a key for that bucket only. Writing is enough for the logger itself; the [RadioTools connection](#on-demand-recordings-in-radiotools) also needs to list and read. For AWS S3, turn on "Bucket name in the host name".
2. Save, and press **Test upload**. It writes a small file next to where the recordings go, and removes it again if the key may delete.
3. Switch on **Record this station** and save.

Saving storage the first time restarts the station once. After that, recording goes on and off live, whenever you want it. Choose MP3, AAC, Opus or FLAC; changing the format restarts the station.

A new file starts at the top of every hour, and also when recording starts or the station restarts. Files are named after the moment they start, in the server's time zone (`TZ` in `.env`), with the UTC offset so that the hour that repeats in autumn gets two files:

```text
<folder>/<station>/2026/12/19/<station>_2026-12-19_14-00-00+0100.mp3
```

The engine uploads a file as soon as it is finished, and deletes it from the server once it is stored. When uploads fail, files wait in the `audiostack_engine-data` volume and are retried, up to `LOGGER_BACKLOG_MB` per station (10 GB by default); past that the oldest are deleted. Failed uploads, recovery, lost files and write errors appear under Events and go to the alert webhook. The bucket's own lifecycle rules decide how long recordings are kept.

Sizes per hour: about 58 MB at 128 kbps MP3, and about 400 MB for FLAC.

#### On-demand recordings in RadioTools

[RadioTools](https://rivi.software) plans a station's broadcasts and can hold one on-demand recording per broadcast that has aired. With a RadioTools connection, AudioStack makes that recording by itself: once a broadcast is over, it cuts the broadcast out of the logger's hour files, uploads the cut to the station's media library in RadioTools and attaches it to the broadcast. The recording arrives **unpublished**: someone at the station listens and publishes it in RadioTools. AudioStack never publishes one.

The connection is an addition to the logger, not a replacement: it works while the logger records the station in **MP3** and has its storage set up, and does nothing while "Record this station" is off. The upload to object storage goes on as before. MP3 is the one logger format RadioTools' media library takes, and it is cut without encoding it again, so nothing is lost in quality. With another format the dashboard refuses to switch the connection on.

1. In RadioTools, open **Planning › On demand** and tick each show that should get its recordings under **Automatic recordings**. Then create a credential of the type **AudioStack** under **Settings › Credentials**. It has the scopes `schedule:read`, `schedule:write`, `content:read` and `content:write`, and not `publish:write`.
2. In AudioStack, open the station, go to **Logger**, and under **RadioTools** fill in the address (for example `https://app.radiotools.example`), the station's id in RadioTools and the token.
3. Save, and press **Test connection**. It reads the station's planning, and says what to check when that fails: the address, the token or the station id. When the connection works but no show is ticked in RadioTools, it says that too, and so does the Logger tab: nothing is added until a show asks for it.
4. Switch on **Add recordings to RadioTools** and save. Nothing restarts.

What happens then:

- Every five minutes the engine reads the planning. A broadcast gets a recording when its show asks for it in RadioTools, it has aired (it is over, was not cancelled and is not on air any more), and it has no recording yet. A broadcast that has one keeps it, also when someone adds one while AudioStack is uploading: theirs wins.
- The recording follows the planned start and end of the broadcast, to the second, and appears in RadioTools a few minutes after the end. A broadcast that runs over is cut at its planned end.
- Hour files that such a broadcast needs stay on the server after their upload to object storage, until the recording is in RadioTools. They count for `LOGGER_BACKLOG_MB`, which still deletes the oldest files first. The Logger tab shows how many are kept. Switching the connection off frees them after an hour, so there is time to fill in another token.
- An hour file that is gone from the server is read from object storage: when a show is ticked in RadioTools after its broadcast was uploaded, for example. The storage key must be allowed to list and read the bucket for that. When it is not, the broadcast is tried again like any other failure, and the warning says so.
- A recording with a hole is worse than none. When more than 60 seconds of a broadcast are in no hour file, on the server or in object storage (the logger was off, the server was down), nothing is uploaded and a warning says how much is missing. A gap of a few seconds, as a station restart leaves, is fine.
- RadioTools takes recordings of up to six hours and 500 MB. A longer or larger broadcast gets none, with a warning. At 128 kbps six hours fit; at 256 kbps and more, about four hours do.
- When RadioTools cannot be reached or refuses an upload, the broadcast is tried again, after 2, 4, 8 minutes and so on up to an hour, until 24 hours after its end. Then it is given up on and its files are released.

A failure, the recovery, every broadcast that got no recording and every recording that was added appear under Events; failures, recoveries and broadcasts without a recording also go to the alert webhook. The token is stored with the station, like the storage secret of the logger, and is sent to nothing but the address you filled in.

### Alerts and now playing

**Settings → Alerts** takes a webhook address. It receives a JSON message for every warning, error and recovery, with a `text` field that Slack, Mattermost and Discord display.

A playout system can push now-playing information with the station's token (shown on the station's Settings tab):

```bash
curl -X POST https://stream.example.com:8443/api/public/stations/<station>/metadata \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"title": "Song", "artist": "Band"}'
```

## Running it

All commands run in the installation directory.

```bash
sudo docker compose ps                  # state of the five services
sudo docker compose logs -f engine      # Liquidsoap output of every station
sudo git pull && sudo docker compose pull && sudo docker compose up -d   # update
sudo docker compose restart server      # restart the dashboard; audio keeps running
sudo docker compose down                # stop everything: every station goes off air
```

**Prebuilt images.** CI publishes every tested build of `main` and every release to `ghcr.io/rivi-software/audiostack`. Two lines in `.env` say which ones the server runs:

```bash
AUDIOSTACK_REGISTRY=ghcr.io/rivi-software/audiostack
AUDIOSTACK_VERSION=v1.2.0        # or main, latest, sha-<12 characters of the commit>
```

The installer writes them: `main`, or the release when a release tag is checked out. It keeps values that are already there.

**Building on the server.** Without those two lines, the server builds its own images and updates with `sudo git pull && sudo docker compose up -d --build`. Run `sudo deploy/install.sh --build` to switch to building. An installation that builds on x86_64 switches to the prebuilt images when you run the installer again without `--build`.

**Update from the dashboard** under **Settings → Updates**. Pick a version (`main`, `latest` or a release), press **Check**, and the page lists the services that installing it would restart, and what listeners notice. Nothing restarts until you press **Install**. The update then:

- with prebuilt images: pulls the images of that version, writes it to `AUDIOSTACK_VERSION` in `.env`, and if the installation directory is a clean git checkout, checks out the commit the images were built from, so `docker-compose.yml` matches them;
- with images built on the server: fetches the code, checks out `main` or the release tag, and builds the images. This takes several minutes, during which everything keeps running. The checkout must have no local changes;
- restarts only the services whose image changed, and waits until all of them are healthy. If one does not come up within five minutes, it puts back the previous images, `.env` and checkout, and starts those again.

The outcome appears under Events and goes to the alert webhook. A check or update runs in a container of its own, `audiostack-update-<time>`, so `sudo docker logs` on it shows the whole output, also when the dashboard was restarted along the way.

The `updater` service has the Docker socket, which is full control over the server. Only the controller can reach it, on a network of their own, with `UPDATER_TOKEN`, and it does nothing but check for and install a version of AudioStack from the registry in `.env`. `WEB_UPDATES=false` in `.env` turns updating from the dashboard off. A registry that needs a login (`docker login`) also needs `AUDIOSTACK_DOCKER_CONFIG` in `.env`, see [.env.example](.env.example). Installations from before the updater existed get it once with `sudo git pull && sudo docker compose up -d` (add `--build` when building on the server).

**Back up** two volumes: `audiostack_server-data` (stations, users, listener history) and `audiostack_media` (emergency files). `audiostack_caddy-data` holds the certificates; it can be recreated, but keep it if you can.

**Start again from nothing** (deletes stations, users and history):

```bash
sudo docker compose stop server && sudo docker compose rm -f server
sudo docker volume rm audiostack_server-data
sudo docker compose up -d server
```

**When someone leaves**, delete their dashboard account. That ends their sessions, but every dashboard user can see the secrets that the stations use, and those stay valid: the Icecast passwords (in a station's generated script) and the SRT passphrases. To shut them out completely:

1. In the dashboard, give each station's inputs a new SRT passphrase, and send it to the studios.
2. Put new values in `.env` for `ICECAST_SOURCE_PASSWORD`, `ICECAST_ADMIN_PASSWORD` and `ICECAST_RELAY_PASSWORD` (`LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 40` makes one), then run `sudo docker compose up -d`. Icecast and the dashboard restart with the new passwords, so the streams stop for a few seconds.

### Monitoring with Datadog

Optional. [deploy/datadog](deploy/datadog) runs a Datadog Agent next to AudioStack, and the controller sends it metrics and traces. AudioStack has to be running first, because the Agent joins its network.

```bash
cd /opt/audiostack/deploy/datadog
sudo cp .env.example .env && sudo chmod 600 .env   # fill in DD_API_KEY, DD_SITE and STREAM_DOMAIN
sudo docker compose up -d
```

Then add `OTEL_EXPORTER_OTLP_ENDPOINT=http://datadog-agent:4318` to AudioStack's own `.env`, and run `sudo docker compose up -d` in `/opt/audiostack`. That restarts the dashboard; audio keeps running.

What arrives in Datadog:

| What | Where it comes from |
| --- | --- |
| CPU, memory, disk and network of the server, and of every container | The Agent |
| The log of every container, as `service:audiostack-proxy`, `-icecast`, `-engine`, `-server` and `-updater` | The Agent |
| Whether a stream page and the dashboard answer from outside, how fast, and how many days their certificates are still valid (`network.http.*`, `http.ssl.days_left`) | The Agent, every 30 seconds |
| `audiostack.*` metrics, see below | The controller, every 15 seconds |
| A trace of every dashboard and API request, with its calls to the engine and the updater | The controller |

| Metric | Tags | Meaning |
| --- | --- | --- |
| `audiostack.engine.up`, `audiostack.icecast.up` | | 1 when the controller reaches it |
| `audiostack.station.running` | `station` | 1 when the station's process runs |
| `audiostack.station.on_air` | `station`, `source` | 1 for the kind of source on air: `studio`, `emergency` or `none` (dead air); 0 for the others |
| `audiostack.station.program.peak` | `station` | Peak level of what goes out, in dBFS |
| `audiostack.station.listeners` | `station`, `stream`, `protocol`, `codec` | Current listeners |
| `audiostack.input.connected`, `.silent`, `.buffer`, `.srt.rtt`, `.srt.dropped_packets` | `station`, `input` | Each studio line. The last three only while a studio is connected |
| `audiostack.output.connected` | `station`, `mount` | 1 when the Icecast mount has its connection |
| `audiostack.hls.update_age` | `station` | Seconds since an HLS playlist was written |
| `audiostack.logger.recording`, `.pending_files`, `.pending_bytes` | `station` | The audio logger, when it is set up |
| `audiostack.events` | `type`, `level`, `station` | Count of what appears under Events: `failover`, `dead_air`, `station_crashed`, `update_failed` and so on |

What is not known is not sent: while the engine is down there is no `audiostack.station.*` but the Icecast listeners, and `audiostack.engine.up` is 0. Good alerts to begin with: `audiostack.station.on_air{source:none}` above 0, `audiostack.engine.up` below 1, and no data from the server at all.

Good to know:

- Listeners stay anonymous: no metric or trace holds an address, and the Agent shortens every address in the logs before they leave the server (`203.0.113.x`). It also hides the first-run setup code.
- The Agent has the Docker socket, like the updater, so it has full control over the server. That is why its remote configuration is off.
- The Agent is a Docker Compose project of its own. Updating AudioStack does not touch it, and trouble with the Agent cannot make an update fail. Update the Agent with `sudo docker compose pull && sudo docker compose up -d` in `deploy/datadog`.
- `audiostack.*` are custom metrics, which Datadog bills by the number of tag combinations: about 20 per station with one input and five streams.
- The controller speaks plain OpenTelemetry (OTLP over HTTP), so `OTEL_EXPORTER_OTLP_ENDPOINT` can also point at another collector.

**Check an installation from the outside** with [scripts/smoke-test.sh](scripts/smoke-test.sh). It needs a fresh installation, because it creates a temporary account.

## Developing

The repository is a Bun workspace.

| Path | Contents |
| --- | --- |
| `packages/shared` | Configuration schema, codec catalog, the Liquidsoap and Icecast config generators, API types |
| `packages/engine` | The engine agent, and `liq/lib.liq`, the Liquidsoap library every station script includes |
| `packages/server` | The controller, including its metrics and traces (`src/telemetry.ts`) |
| `packages/web` | The dashboard (React, Vite, Tailwind) |
| `packages/updater` | The updater: checks for and installs new versions with Docker Compose |
| `client` | AudioStack Link (Go), its Windows installer and its macOS app |
| `docker`, `deploy`, `scripts` | Images, the Linux installer, test and helper scripts |
| `.github/workflows` | CI and the release, on GitHub Actions |

```bash
bun install
bun run typecheck
bun test packages/engine        # supervisor logic, against stand-ins for Liquidsoap, S3 and RadioTools
cd packages/web && bun run mock # a mock API, to work on the dashboard alone
```

`scripts/dev-up.sh` starts Icecast, the engine and the controller on macOS with Apple's `container` tool, and `bun scripts/e2e.ts` then runs the end-to-end test: an operator, a studio, listeners, PostHog and an alert webhook against the real services.

`docker-compose.yml` needs Docker on Linux. It does not run under Apple's `container` tool, which cannot share a volume between two containers.

## CI and releases

CI runs on every pull request and on every push to `main`, in two places.

[Depot CI](https://depot.dev/docs/ci/overview) runs [.depot/workflows/ci.yml](.depot/workflows/ci.yml). The images are built with `depot bake` on Depot's builders, which share a layer cache between runs:

| Job | What it does |
| --- | --- |
| Server packages | Type check, unit tests, dashboard build, and a generated station script checked by the Liquidsoap of the engine image. |
| Whole stack in Docker | Builds the five images from `docker-compose.yml`, starts them with `docker compose`, and runs [scripts/smoke-test.sh](scripts/smoke-test.sh) against them, with an ffmpeg sending over SRT as the studio. On `main` and on version tags it also publishes the images (see below). |

GitHub Actions runs [ci.yml](.github/workflows/ci.yml), for AudioStack Link. It stays on GitHub because its installer is tested on Windows and its app is built on a Mac, and Depot CI has neither:

| Job | What it does |
| --- | --- |
| AudioStack Link | `gofmt`, `go vet` for Windows, Linux and macOS, unit tests, the client's end-to-end test, and the release files for Windows and Linux: the installer and the Linux programs. |
| AudioStack Link for macOS | On a Mac: unit tests, the universal app with its ffmpeg in a disk image, and a smoke test that streams and records with the built app. |
| AudioStack Link on Windows | Unit tests on Windows. Then the installer, for real: install, stream a test tone with the installed ffmpeg, set up the service, update while it runs, uninstall. |

Run the Depot CI workflow on your own changes before pushing them: `depot ci run --workflow .depot/workflows/ci.yml` (add `--job stack` for one job). It uploads uncommitted changes as a patch.

### Images

The build pushes the images to the private Depot registry, `kzms2z74wl.registry.depot.dev/audiostack`. Once they pass the smoke test, they are copied to the public `ghcr.io/rivi-software/audiostack`. Both have `proxy`, `icecast-kh`, `engine`, `server` and `updater`, with these tags:

| Tag | Points to |
| --- | --- |
| `sha-<12 characters of the commit>` | Every push to `main` and every version tag. In the Depot registry also before the smoke test has run. |
| `main` | The latest commit on `main` that passed the smoke test. |
| `v1.2.0` | A version tag that passed the smoke test. |
| `latest` | The latest release that is not a pre-release. |

Pull requests build and test the images but publish nothing. A pull request from a fork gets no Depot token, so it builds with the Docker on the runner instead. Publishing to GHCR uses the Depot CI secret `GHCR_TOKEN`, a GitHub token with `write:packages`: Depot CI's own `GITHUB_TOKEN` cannot push to GitHub Packages. Without the secret, the images only go to the Depot registry.

Both GitHub Actions workflows run on [Depot's runners](https://depot.dev/docs/github-actions/overview) (`depot-ubuntu-24.04`, `depot-windows-2025`) instead of GitHub's.

### Making a release

```bash
git tag v1.2.0
git push origin v1.2.0
```

The tag starts two things. Depot CI builds and tests the images of that commit and publishes them as `v1.2.0` (and `latest`). [release.yml](.github/workflows/release.yml) on GitHub runs the AudioStack Link part of CI on that commit, with AudioStack Link built as version 1.2.0. When everything passed, it creates the GitHub release `v1.2.0` and attaches the files CI built and tested:

| File | For |
| --- | --- |
| `AudioStack-Link-Setup-1.2.0.exe` | Windows 10 and 11, 64-bit. One installer: the program and its ffmpeg. |
| `audiostack-link-1.2.0-linux-amd64.tar.gz`, `…-linux-arm64.tar.gz` | Linux, command line only |
| `AudioStack-Link-1.2.0-macOS.dmg` | macOS 13 or later, Apple silicon and Intel: the menu bar app, ffmpeg included |
| `SHA256SUMS.txt` | Checksums of the files above |

A tag with a suffix, such as `v1.2.0-rc.1`, gives a pre-release. If a run fails halfway, start it again from the Actions page: it adds to the release that is there.

Good to know:

- The release does not touch a running server. Update it from the dashboard (Settings → Updates), or by hand: check out the new tag (`sudo git fetch --tags && sudo git checkout v1.2.0`), set `AUDIOSTACK_VERSION=v1.2.0` in `.env` and run `sudo docker compose pull && sudo docker compose up -d`. A server that [builds its own images](#running-it) runs `sudo docker compose up -d --build` after the checkout instead.
- The installer is not signed, so Windows shows a warning before it starts. Signing needs a code signing certificate.
- The ffmpeg inside the installer is fixed in [client/installer/ffmpeg.env](client/installer/ffmpeg.env). A new ffmpeg is a change to that file.

## Known limits

- **Windows client**: the streaming core is tested against this server. CI installs the program on Windows Server and streams a test tone there, as a program and as a service. That machine has no sound cards and nobody looking at it: the tray icon and real sound cards have not been tried yet.
- **Restarts without disconnecting listeners** cover MP3 and AAC mounts. Listeners on Opus, Vorbis and FLAC mounts, and HLS players, are interrupted for the few seconds a station restart takes.
- **Icecast configuration reloads** make Icecast refuse new connections for an instant. The proxy retries, so listeners who come through it do not notice. A player that connects straight to port 8000 at that moment has to retry.
- **Listener limits** are kept by the engine: Icecast asks it before it lets a listener onto a station that has a limit. While the engine is restarting or being updated, Icecast lets every listener in, so a station can end up over its limit for a while. An HLS listener keeps their place until about 40 seconds after they stop listening. Anyone can use up a limit by opening enough connections. `ICECAST_MAX_CLIENTS` in `.env` is a separate limit, on all Icecast connections of the server together.
- **Port 8000** is closed to the outside by default. If you open it (`ICECAST_BIND=0.0.0.0`), listeners who use it over IPv6 are logged with an internal address.
- **Audio logger**: a file in progress lives on the server's disk until its hour is over. If the server is lost, so is that hour. A logger file is what the station sends out, before Icecast and HLS: it does not prove what listeners received.
- **Recordings for RadioTools** are cut from the hour files on the server, and from object storage for the ones that are gone from it. Files are looked for under the station's current short name, folder and bucket: a broadcast from before one of these changed gets no recording when its files are gone from the server. A recording can open with a few milliseconds that a player skips, because it starts in the middle of an MP3 stream. An upload that RadioTools ends up not using, because someone added a recording at the same moment, stays in its media library as an unused file.
- **Clock drift** between a studio and the server is corrected by resampling by up to 500 ppm. That code was adapted from zwfm-liquidsoap and has run here for minutes, not for days.

## Credits

The SRT input chain in `lib.liq` (buffer trimming and the clock-drift controller) is adapted from [zwfm-liquidsoap](https://github.com/oszuidwest/zwfm-liquidsoap) by Omroepstichting ZuidWest and Stichting BredaNu, MIT licensed. The emergency copies in Icecast follow an idea from [AzuraCast](https://github.com/AzuraCast/AzuraCast).

## Contributing

Bug reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to set up, test and submit a change. Contributors sign the [Contributor License Agreement](CLA.md) once, on their first pull request. To report a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## License

AudioStack is released under the [MIT License](LICENSE). AudioStack Link's Windows installer and macOS app bundle FFmpeg, which has licences of its own; they come with the program in `LICENSES.txt`. The FFmpeg in the macOS app is a GPL build.

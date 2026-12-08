# Running headless in a container

The image bundles Node 22 and Google Chrome. Chrome is used only for the
one-time login and the silent cookie refresh; `list`, `transcript`, `download`
and friends are plain HTTPS calls.

## Why authentication works this way

Google Recorder has no public API and no OAuth flow. Every known client
authenticates with a **Google web session** (`SAPISID` → `SAPISIDHASH`) plus the
public `X-Goog-Api-Key`. There is no token, service account or device code to
put in an environment variable.

So a headless deployment needs a **browser session**, and the options differ
only in how that session gets created:

| Method | Chrome in container | Re-login effort | Recommended |
|---|---|---|---|
| [A. Log in on a desktop, copy the profile](#a-log-in-on-a-desktop-copy-the-profile) | needed for refresh | copy the profile again | **yes** |
| [B. Forward a display into the container](#b-forward-a-display-into-the-container) | needed | run `auth` again | if the host has a desktop |
| [C. Paste cookies](#c-paste-cookies-no-browser-profile) | not needed | paste again | last resort |

The profile is stored under `/config/browser-profile` and is opened with
Chrome's portable `--password-store=basic` setting, which is what makes it
readable after it moves to another machine (see
[Why the profile survives the move](#why-the-profile-survives-the-move)).

## A. Log in on a desktop, copy the profile

### 1. On a Linux desktop

```bash
git clone https://github.com/benklop/google-recorder-cli.git
cd google-recorder-cli
npm ci
npm run build

export GOOGLE_RECORDER_CONFIG_DIR="$PWD/config"
node dist/cli.js auth          # a Chrome window opens; sign in to Google
node dist/cli.js auth --check  # should print "Authentication is valid."
```

You now have:

```
config/auth.json                 # cookies + API key (mode 0600)
config/browser-profile/          # the dedicated Chrome profile
```

#### Flatpak Chrome (Fedora Silverblue, Bazzite, …)

If Chrome is installed as the Flatpak and there is no native `google-chrome`,
the CLI detects it automatically and drives its exported launcher — `auth`
opens the Flatpak window with no configuration. To force it (or for a per-user
install):

```bash
export GOOGLE_RECORDER_CHROME_PATH=/var/lib/flatpak/exports/bin/com.google.Chrome
# per-user install: "$HOME/.local/share/flatpak/exports/bin/com.google.Chrome"
node dist/cli.js auth
```

`google-recorder config` prints the resolved target, e.g.
`Chrome: /var/lib/flatpak/exports/bin/com.google.Chrome`.

Two Flatpak details:

- The Flatpak gets a **private `/tmp`**, so a config dir under `/tmp` on the
  desktop does not persist. The default `~/.config/google-recorder` is in the
  shared home (`filesystems=home`) and is fine.
- The profile it writes with `--password-store=basic` has been verified to
  decrypt and read correctly inside the container image.

### 2. Copy it to the server

```bash
rsync -a \
  --exclude 'browser-profile/Singleton*' \
  --exclude 'browser-profile/DevToolsActivePort' \
  --exclude 'browser-profile/Default/Cache' \
  --exclude 'browser-profile/Default/Code Cache' \
  ./config/ server:/srv/google-recorder/config/

# uid 1000 is the container's `node` user
ssh server 'chown -R 1000:1000 /srv/google-recorder/config'
```

Excluding the `Singleton*` / `DevToolsActivePort` files avoids a stale
"another Chrome instance is using this profile" lock.

### 3. On the server

```bash
docker compose run --rm google-recorder auth --check
docker compose run --rm google-recorder list
```

From then on commands run headless. When the cookies eventually expire the CLI
launches the copied profile headlessly, refreshes them, and retries — no
interaction. Re-copy the profile only if Google ends the *account* session
(weeks/months), which prints an actionable error.

## B. Forward a display into the container

Use this when the Docker host has a desktop session (Linux/X11):

```bash
mkdir -p config && chown 1000:1000 config

docker run --rm -it \
  -e DISPLAY="$DISPLAY" \
  -v /tmp/.X11-unix:/tmp/.X11-unix:rw \
  -v "$HOME/.Xauthority:/home/node/.Xauthority:ro" \
  -e XAUTHORITY=/home/node/.Xauthority \
  -v "$PWD/config:/config" \
  google-recorder-cli auth
```

On an SELinux host (Fedora/RHEL), add `,z` to the `/tmp/.X11-unix` mount or run
the container with `--security-opt label=disable`.

The Chrome window appears on the host desktop; sign in there. The profile stays
in `./config` and is used headlessly afterwards.

`auth --manual` and `auth --check` never need a display.

## C. Paste cookies (no browser profile)

If you cannot create a browser profile at all, paste a `Cookie:` header from a
signed-in browser (DevTools → Network → any `recorder.google.com` request):

```bash
docker compose run --rm -it google-recorder auth --manual
```

The API key is fetched automatically from `/clientconfig`, so no DevTools
digging for `X-Goog-Api-Key` is needed. Commands work until the cookies expire;
because there is no profile, silent refresh cannot run, so you paste again.
Use this as a fallback, not the primary setup.

## Why the profile survives the move

Chrome encrypts cookies with a key derived from the OS keyring on Linux and
macOS. A profile created with the desktop keyring is therefore **not** readable
inside a container (the key never leaves the desktop's secret service). This
fork always launches the dedicated profile with `--password-store=basic`, which
uses Chrome's fixed, portable key instead. The result is verified by seeding a
cookie in one container and reading it back in a fresh one.

Caveats:

- The **desktop must be Linux**. macOS Chrome keeps the key in Keychain and
  ignores `--password-store`, so a macOS profile will not decrypt in the
  container — use method B or C instead.
- Do not open the copied profile with a Chrome that uses a keyring
  (`--password-store=gnome-libsecret` / `kwallet`); that rewrites it into a
  non-portable profile.

## How refresh works in the container

- **401** → `refreshCookies()` launches Chrome headless with the profile,
  navigates to Recorder, saves fresh cookies and the current API key, retries.
- **403 `unregistered callers`** (the API key rotated) → the key is fetched
  from `https://recorder.google.com/clientconfig` with no browser, saved, and
  the request retried. The bundled public key is the last resort.
- **Refresh impossible** (profile gone, account session ended) → the command
  fails with `Authentication expired…`, and you re-seed the profile.

## Volumes, ownership and secrets

- `/config` — `auth.json` and the Chrome profile. **This is a credential.**
  Treat the volume like a password store; `auth.json` is written mode `0600`.
- `/downloads` — default working directory for bulk output.
- The container runs as uid/gid **1000** (`node`). Bind mounts must be writable
  by that uid; the entrypoint fails with a clear message if they are not.
- **Rootless Podman** maps container uids into a subuid range, so a directory
  owned by your host uid is *not* writable by container uid 1000. Either map
  the user (`podman run --userns=keep-id …`, or `userns_mode: keep-id` in
  compose) or fix the mapped ownership:
  `podman unshare chown -R 1000:1000 ./config`. With Docker, a plain
  `chown -R 1000:1000 ./config` is enough.

`auth.json` contains live Google session cookies. Do not bake it into an image,
commit it, or attach it to a support ticket.

## Scheduling

The image is a CLI, not a daemon. Run it from a timer:

```ini
# /etc/systemd/system/google-recorder-sync.service
[Unit]
Description=Google Recorder sync
After=docker.service

[Service]
Type=oneshot
WorkingDirectory=/srv/google-recorder
ExecStart=/usr/bin/docker compose run --rm google-recorder download --skip-existing -n 500
ExecStart=/usr/bin/docker compose run --rm google-recorder download-audio --skip-existing -n 500
```

```ini
# /etc/systemd/system/google-recorder-sync.timer
[Unit]
Description=Daily Google Recorder sync

[Timer]
OnCalendar=daily
Persistent=true

[Install]
WantedBy=timers.target
```

Cron equivalent:

```cron
17 4 * * * cd /srv/google-recorder && docker compose run --rm google-recorder download --skip-existing -n 500
```

Only one process may use the profile at a time; the timer above is serialised
by `Type=oneshot`, but avoid overlapping cron runs.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `No X display found` | `auth` needs a GUI; use method A, B, or `--manual`. |
| `/config is not writable by uid 1000` | Docker: `chown -R 1000:1000` the bind mount. Rootless Podman: `podman unshare chown -R 1000:1000`, or run with `--userns=keep-id`. |
| `Could not find Chrome` | The image ships Chrome; this means you overrode `GOOGLE_RECORDER_CHROME_PATH`/`CHANNEL`. |
| Chrome exits immediately | Set `GOOGLE_RECORDER_CHROME_NO_SANDBOX=1` (the image default) or grant user namespaces. |
| `Target page, context or browser has been closed` | Usually a stale profile lock or OOM; remove `browser-profile/Singleton*` and give the container more memory. |
| `403 … unregistered callers` | Key rotated and `/clientconfig` was unreachable; check egress to `recorder.google.com`. |
| `401` and no silent refresh | The copied profile's Google session ended; re-seed from the desktop. |
| `404` on audio | Cookies stale; run `auth --refresh`, else re-seed. |

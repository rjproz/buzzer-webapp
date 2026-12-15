# Remote deploy requirements

`deploy/deploy.sh` only **copies** files and then runs one command on the server. It never unpacks
archives, loads images or starts anything itself — that is the job of `RUN_CMD`.

## 1. Usage

```sh
# one config per server, gitignored
cp deploy/confs/deploy.conf.example deploy/confs/prod.conf
$EDITOR deploy/confs/prod.conf

sh deploy/deploy.sh                # build once, deploy every deploy/confs/*.conf
sh deploy/deploy.sh prod           # only prod
sh deploy/deploy.sh prod staging   # selected servers
sh deploy/deploy.sh -sb prod       # skip the build (re-sync only)
sh deploy/deploy.sh --list         # list available configs
BUILD=0 sh deploy/deploy.sh        # same as -sb
CONFIG=/path/to/x.conf sh deploy/deploy.sh   # one explicit file
```

Each run: build once (unless skipped) → `rsync` the contents of `SYNC_DIR` (default `build/`)
into `REMOTE_DIR` → `ssh "$TARGET" "cd '$REMOTE_DIR' && $RUN_CMD"`. All configs are attempted;
the summary lists each result and the script exits `1` if any server failed.

Config keys: `DEPLOY_USER`, `DEPLOY_HOST`, `DEPLOY_PORT`, `DEPLOY_KEY`, `REMOTE_DIR`
(absolute, required); optional `SYNC_DIR` (default `build`), `RUN_CMD` (default `sh run.sh`),
`IGNORE_PATTERNS` (rsync `--exclude` entries).

## 2. Requirements for `RUN_CMD`

Whatever you set as `RUN_CMD` must be able to take the freshly synced folder and bring the
service up on its own. Specifically it must:

1. **Run from `REMOTE_DIR`.** The deploy sets the working directory with
   `cd '$REMOTE_DIR' && $RUN_CMD`, so relative paths (`mount/`, `.env`, `gamebackend.tar`) resolve
   next to the deployed files.
2. **Unpack every deployment artifact.** The sync leaves archives and images as-is. `RUN_CMD`
   must load/extract them, e.g. `docker load -i gamebackend.tar`, `tar -xf ...`, `unzip ...`.
3. **Start the service itself.** After unpacking it must (re)start the app — `docker run -d ...`,
   or whatever replaces it — with the runtime config (`--env-file .env`, the `mount/` bind mount,
   ports).
4. **Replace the previous instance.** Stopping/removing the old container or process must be part
   of the same command, so a second deploy is not blocked by "name already in use".
5. **Be non-interactive and idempotent.** No prompts, no assumptions that a previous run left
   nothing behind. Running it twice in a row must produce the same result.
6. **Fail loudly.** Exit non-zero on any error, so the deploy can report `FAILED` and return
   `1`. Do not end the script with a command that always succeeds (e.g. `docker rmi`) unless the
   earlier steps are checked.

The deploy cannot verify any of this: it only sees the exit status of `RUN_CMD`.

## 3. Example

The default `RUN_CMD` is `sh run.sh`, using the `build/run.sh` shipped inside `build/`.
For Buzzer, subpath hosting is configured with nginx `proxy_set_header X-Forwarded-Prefix /buzzerapp;`;
the runner takes no mount-path arguments. Generic example:

```sh
docker load -i gamebackend.tar          # unpack the image
docker rm -f gamebackend                # replace the old instance
docker run -d --name gamebackend \
  --env-file .env \
  --mount type=bind,source="$PWD/mount/",target=/app/mount/ \
  -p 3001:3000 \
  gamebackend:latest                    # start the service
```

## 4. Common pitfalls

| Pitfall | Effect |
|---|---|
| Script has no `set -e` and ends with a command that succeeds | Deploy reports `ok` while nothing runs |
| `docker stop x && docker rm x` | On a stopped container `stop` fails, `rm` is skipped, next `docker run --name x` fails |
| `.env` missing or renamed | Container exits immediately (`S3_UPLOAD_TOKEN_SECRET` required) |
| Artifacts unpacked outside `REMOTE_DIR` | Next deploy's `rsync --delete` cannot see or refresh them |

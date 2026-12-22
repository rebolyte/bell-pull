# Bell Pull

## Installation

1. Clone the repository
2. Install [mise](https://mise.jdx.dev/):

```shell
brew install mise
```

If you haven't set up Mise before:

```shell
# set up shell
echo 'eval "$(mise activate bash)"' >> ~/.bashrc

# trust config file in this project
mise trust

mise activate
```

Mise will set up Bun. Install [prek](https://prek.j178.dev/installation/) before running `bun install`, which installs both Git hooks in local checkouts.

Pre-commit validates staged files, lints JavaScript and TypeScript, and checks formatting. Pre-push runs the full format, lint, type, and test checks from CI.

## Quick Start

1. Copy `.env.example` to `.env` and fill in values
2. Start the server:

   ```bash
   mise run dev
   ```

3. Open the interactive dashboard:

   ```
   http://localhost:8001
   ```

## Deployment

### Local one-time setup

1. Log into GHCR. Create a classic token at: GitHub -> Settings -> Developer settings -> Personal access tokens. Needs: `write:packages`, `read:packages`.

```bash
docker login ghcr.io -u $YOUR_USERNAME
```

(interactively paste in GH token)

2. Fill in VPS values in your local `.env` file. `VPS_TS_IP` is the VPS Tailscale IP, so your machine must be on the tailnet to deploy.

### VPS one-time setup

1. Install Docker
2. `docker login ghcr.io -u $YOUR_USERNAME` (interactively paste in GH token)
3. `mkdir -p ~/bell-pull/data`
4. Create `~/bell-pull/.env` with config/auth and `DATABASE_PATH=/app/data/bell-pull.db`. Keep the file outside the data directory and backups.
   - `TELEGRAM_WEBHOOK_SECRET` uses `openssl rand -hex 32`. Telegram accepts only letters, digits, underscores, and hyphens, so standard Base64 output can fail.
   - `SECRETS_KEY` uses `openssl rand -base64 32`. It encrypts plugin secrets in the DB. Store a copy in a password manager.

5. Install [Tailscale](https://tailscale.com/) and put `TAILSCALE_IP`, `DOMAINNAME`, `ACME_EMAIL` and `BASIC_AUTH` (from `htpasswd -nB user`) in `/etc/environment`
6. `docker network create traefik_proxy`
7. Install Traefik and add bellpull to your docker-compose.yml. Public port 8000 is served over HTTPS; admin port 8001 is reachable only over Tailscale:

<details>
<summary>docker-compose.yml</summary>

```yaml
# env vars are set in /etc/environment

services:
  traefik:
    image: traefik:v3.6
    container_name: traefik
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
      - "${TAILSCALE_IP}:8084:8084" # Tailscale-only bellpull admin
    command:
      - --log.level=INFO
      - --providers.docker=true
      - --providers.docker.exposedbydefault=false
      - --providers.docker.network=traefik_proxy
      - --entrypoints.web.address=:80
      - --entrypoints.web.http.redirections.entrypoint.to=websecure
      - --entrypoints.web.http.redirections.entrypoint.scheme=https
      - --entrypoints.websecure.address=:443
      - --entrypoints.ts-bellpull.address=:8084
      - --certificatesresolvers.letsencrypt.acme.email=${ACME_EMAIL}
      - --certificatesresolvers.letsencrypt.acme.storage=/etc/traefik/acme.json
      - --certificatesresolvers.letsencrypt.acme.httpchallenge.entrypoint=web
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - ./acme.json:/etc/traefik/acme.json
    networks:
      - traefik_proxy
      - bellpull

  bellpull:
    image: ghcr.io/rebolyte/bell-pull:${BELLPULL_TAG:-latest}
    container_name: bellpull
    restart: unless-stopped
    labels:
      - traefik.enable=true
      - traefik.docker.network=bellpull

      # Public (port 8000): Telegram webhook, health ingest, OAuth callbacks
      - traefik.http.routers.bellpull-public.rule=Host(`bellpull.${DOMAINNAME}`)
      - traefik.http.routers.bellpull-public.entrypoints=websecure
      - traefik.http.routers.bellpull-public.tls.certresolver=letsencrypt
      - traefik.http.routers.bellpull-public.service=bellpull-public-svc
      - traefik.http.services.bellpull-public-svc.loadbalancer.server.port=8000

      # Admin (port 8001): Tailscale only, basic auth
      - traefik.http.routers.bellpull-admin.rule=PathPrefix(`/`)
      - traefik.http.routers.bellpull-admin.entrypoints=ts-bellpull
      - traefik.http.routers.bellpull-admin.service=bellpull-admin-svc
      - traefik.http.routers.bellpull-admin.middlewares=bellpull-admin-auth
      - traefik.http.middlewares.bellpull-admin-auth.basicauth.users=${BASIC_AUTH}
      - traefik.http.services.bellpull-admin-svc.loadbalancer.server.port=8001
    env_file:
      - ${HOME}/bell-pull/.env
    volumes:
      - ${HOME}/bell-pull/data:/app/data
    networks:
      - bellpull # shared only with traefik, so other containers can't reach 8000/8001

networks:
  traefik_proxy:
    external: true
  bellpull:
    name: bellpull # fixed name so the traefik.docker.network label matches
```

</details>

### Telegram setup

Once your domain is set up, set the webhook with `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` (`openssl rand -hex 32`) and `PUBLIC_URL` in the environment. Requests without the matching secret header are rejected.

```bash
mise run set_webhook                             # local, reads .env
mise run set_webhook -- --dry-run                # preview without changing Telegram
docker exec bellpull bun scripts/set-webhook.ts   # VPS
```

See docs [here](https://grammy.dev/guide/deployment-types#how-to-use-webhooks) and [here](https://core.telegram.org/bots/api#setwebhook).

### Subsequent deploys:

```
mise run deploy
```

### Rollback

SSH to the VPS over Tailscale and run these commands from the directory containing `docker-compose.yml` (`VPS_COMPOSE_DIR`). Choose a previously deployed version from GitHub Releases; image tags omit the leading `v` (for example, release `v2026.06.1` uses `2026.06.1`).

```bash
export BELLPULL_TAG=2026.06.1 # replace with the known-good version
docker compose pull bellpull
docker compose up -d bellpull
docker compose ps bellpull
docker compose logs --tail=100 bellpull
```

Confirm the running image and public health endpoint:

```bash
docker inspect --format '{{.Config.Image}}' bellpull
PUBLIC_URL=$(docker exec bellpull printenv PUBLIC_URL)
curl --fail "${PUBLIC_URL%/}/health"
```

To keep the rollback pinned across SSH sessions and deploys, set `BELLPULL_TAG` in the `.env` beside `docker-compose.yml`. The service's `env_file` (`~/bell-pull/.env`) supplies container settings; it only controls Compose image interpolation if it is also the Compose project's `.env`. An exported shell value overrides the Compose `.env` value.

To return to `latest`, remove the persistent pin, run `unset BELLPULL_TAG`, then repeat the pull and up commands. Rollback changes the image only; it does not restore the database. Check compatibility with any migrations applied since the selected version before rolling back.

### Deploy from GitHub Actions

Run the `Deploy` workflow manually from the Actions tab on `main`. It bumps the calver version, builds and pushes the image to GHCR, tags and releases, then restarts the container on the VPS over SSH and runs the post-deploy check.

The runner joins the tailnet as an ephemeral `tag:ci` node and SSHes to the VPS over Tailscale, so public SSH stays closed.

One-time setup:

1. In Tailscale Access controls, define the tags and replace the default allow-all grant (JSON editor, or Policies in the visual editor):

   ```json
   "tagOwners": {
     "tag:server": ["autogroup:admin"],
     "tag:ci": ["autogroup:admin"]
   },
   "grants": [
     { "src": ["autogroup:member"], "dst": ["*"], "ip": ["*"] },
     { "src": ["tag:ci"], "dst": ["tag:server"], "ip": ["22"] }
   ]
   ```

   `22` is the port sshd listens on over the tailnet. Tagged nodes can't start connections unless a grant allows it.

2. On the VPS, install Tailscale and join as a tagged node (tagged nodes don't expire):

   ```bash
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up --advertise-tags=tag:server
   sudo tailscale set --auto-update
   ```

   If the VPS is already on the tailnet, tag it from Machines -> `...` -> Edit ACL tags instead. Confirm `docker ps` works for the deploy user without sudo.

3. Create a Tailscale OAuth client (Settings -> Trust credentials -> OAuth client) with Keys -> Auth Keys write scope and tag `tag:ci`. Copy the secret right away, it's shown once. Don't use a plain auth key: they expire within 90 days.

4. From the repo root, create a deploy key and set the repo secrets (needs `gh` auth and tailnet access):

   ```bash
   VPS=100.x.y.z         # VPS Tailscale IP or MagicDNS name
   VPS_USER=root         # user that runs docker compose on the VPS
   VPS_PORT=22           # sshd port over the tailnet
   COMPOSE_DIR=/opt/bell-pull  # dir containing docker-compose.yml

   # dedicated key, outside the repo, no passphrase so CI can use it
   ssh-keygen -t ed25519 -f ~/.ssh/bellpull-deploy -N "" -C bellpull-deploy
   # authorize it on the VPS; -f because ssh-copy-id's "already installed"
   # check passes if any other key of yours logs in
   ssh-copy-id -f -i ~/.ssh/bellpull-deploy.pub -p "$VPS_PORT" "$VPS_USER@$VPS"
   # verify with only the deploy key (-F /dev/null skips ~/.ssh/config, which
   # may add other IdentityFiles); docker must work without sudo
   ssh -F /dev/null -o IdentitiesOnly=yes -o IdentityAgent=none \
     -i ~/.ssh/bellpull-deploy -p "$VPS_PORT" "$VPS_USER@$VPS" 'echo ok; docker ps -q | wc -l'

   # OAuth client from step 3 (prompts for each value)
   gh secret set TS_OAUTH_CLIENT_ID
   gh secret set TS_OAUTH_SECRET

   gh secret set VPS_SSH_KEY < ~/.ssh/bellpull-deploy
   # pin the host key; must use the same address as VPS_TS_IP
   ssh-keyscan -p "$VPS_PORT" "$VPS" | gh secret set VPS_TS_KNOWN_HOSTS
   gh secret set VPS_TS_IP --body "$VPS"
   gh secret set VPS_USER --body "$VPS_USER"
   gh secret set VPS_SSH_PORT --body "$VPS_PORT"
   gh secret set VPS_COMPOSE_DIR --body "$COMPOSE_DIR"
   ```

   Put the same VPS values in your local `.env` for `scripts/deploy.sh`.

5. Grant the repo write access to the GHCR package: package page -> Package settings -> Manage Actions access -> add `bell-pull` with Write role.
6. If `main` is protected, allow GitHub Actions to bypass so the version bump commit can be pushed.
7. Confirm `ssh -p <port> <user>@<tailscale-ip>` works and a `Deploy` run succeeds, then close public SSH: create a DigitalOcean cloud firewall (Networking -> Firewalls) with inbound HTTP/HTTPS only, default outbound, and apply it to the droplet. Applying it to the droplet covers its reserved IP too. Leave `sshd` running. Check that `ssh -o ConnectTimeout=6 <user>@<public-ip> true` fails with "Connection timed out" and SSH over the tailnet still works. Don't use `nc -z` for this: VPNs or network extensions on your machine can accept the TCP connection locally and report success.

Break-glass if Tailscale is down: add an inbound SSH rule to that firewall allowing only your current IP, SSH in via the public IP, fix, remove the rule. The web Droplet Console connects over public SSH too, so it won't work while the firewall blocks SSH.

## Inspiration

https://www.geoffreylitt.com/2025/04/12/how-i-made-a-useful-ai-assistant-with-one-sqlite-table-and-a-handful-of-cron-jobs

https://www.val.town/x/geoffreylitt/stevensDemo

## License

MIT

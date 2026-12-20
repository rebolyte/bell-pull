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
3. `mkdir ~/bell-pull-data`
4. Manually create or `scp` up `~/bell-pull-data/.env` with config/auth and `DATABASE_PATH=/app/data/bell-pull.db`
5. Install Traefik, add this service to your docker-compose.yml:

<details>
<summary>docker-compose.yml</summary>

```yaml
# set env vars in /etc/environment

services:
  traefik:
    image: traefik:v3.6
    container_name: traefik
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    command:
      - --providers.docker=true
      - --providers.docker.exposedbydefault=false
      - --entrypoints.web.address=:80
      - --entrypoints.web.http.redirections.entrypoint.to=websecure
      - --entrypoints.websecure.address=:443
      - --certificatesresolvers.letsencrypt.acme.email=$YOUR_EMAIL
      - --certificatesresolvers.letsencrypt.acme.storage=/etc/traefik/acme.json
      - --certificatesresolvers.letsencrypt.acme.httpchallenge.entrypoint=web
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - ./acme.json:/etc/traefik/acme.json

  bellpull:
    image: ghcr.io/rebolyte/bell-pull:latest
    container_name: bellpull
    restart: unless-stopped
    labels:
      - traefik.enable=true
      - traefik.http.routers.bellpull.rule=Host(`bellpull.${DOMAINNAME}`)
      - traefik.http.routers.bellpull.entrypoints=websecure
      - traefik.http.routers.bellpull.tls.certresolver=letsencrypt
      - traefik.http.services.bellpull.loadbalancer.server.port=8000
    env_file:
      - ~/bell-pull-data/.env
    volumes:
      - ~/bell-pull-data:/app/data
```

</details>

### Telegram setup

Once you have your domain set up, set your Telegram bot's webhook callback with a GET request to `https://api.telegram.org/bot<token>/setWebhook?url=<url>` where `url` is `$YOUR_FQDN/webhook/telegram`. Example:

```bash
curl -X GET 'https://api.telegram.org/bot1234:xxx/setWebhook?url=https%3A%2F%2Frando.trycloudflare.com%2Fwebhook%2Ftelegram'
```

See docs [here](https://grammy.dev/guide/deployment-types#how-to-use-webhooks) and [here](https://core.telegram.org/bots/api#setwebhook).

### Subsequent deploys:

```
mise run deploy
```

### Deploy from GitHub Actions

Run the `Deploy` workflow manually from the Actions tab on `main`. It bumps the calver version, builds and pushes the image to GHCR, tags and releases, then restarts the container on the VPS over SSH.

The runner joins the tailnet as an ephemeral `tag:ci` node and SSHes to the VPS over Tailscale, so public SSH stays closed.

One-time setup:

1. On the VPS, install Tailscale and join as a tagged node (tagged nodes don't expire):

   ```bash
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up --advertise-tags=tag:server
   sudo tailscale set --auto-update
   ```

2. In the Tailscale access controls, add:

   ```json
   "tagOwners": {
     "tag:server": ["autogroup:admin"],
     "tag:ci": ["autogroup:admin"]
   },
   "grants": [
     { "src": ["tag:ci"], "dst": ["tag:server"], "ip": ["22"] },
     { "src": ["autogroup:member"], "dst": ["tag:server"], "ip": ["*"] }
   ]
   ```

3. Create a Tailscale OAuth client (Settings -> OAuth clients) with `auth_keys` write scope and tag `tag:ci`.
4. Create a deploy key: `ssh-keygen -t ed25519 -f bellpull-deploy -N ""`. Append `bellpull-deploy.pub` to `~/.ssh/authorized_keys` on the VPS.
5. Get the host key over the tailnet: `ssh-keyscan -p <port> <tailscale-ip>`.
6. Add repo secrets (Settings -> Secrets and variables -> Actions):
   - `TS_OAUTH_CLIENT_ID`, `TS_OAUTH_SECRET`: from step 3
   - `VPS_SSH_KEY`: contents of `bellpull-deploy` (private key)
   - `VPS_TS_KNOWN_HOSTS`: output of step 5
   - `VPS_TS_IP`: the VPS Tailscale IP (100.x) or MagicDNS name
   - `VPS_USER`, `VPS_COMPOSE_DIR`, and optionally `VPS_SSH_PORT` (defaults to 22)
7. Grant the repo write access to the GHCR package: package page -> Package settings -> Manage Actions access -> add `bell-pull` with Write role.
8. If `main` is protected, allow GitHub Actions to bypass so the version bump commit can be pushed.
9. Confirm `ssh <user>@<tailscale-ip>` works, then remove the inbound port 22 rule from the DigitalOcean cloud firewall (keep 80/443). Leave `sshd` running.

Break-glass if Tailscale is down:

1. Add a DigitalOcean cloud firewall rule allowing port 22 from your current IP only, SSH in via the public IP, fix, remove the rule.
2. Use the Recovery Console (droplet -> Access). Needs a root password, so set one ahead of time (`sudo passwd root`).

## Inspiration

https://www.geoffreylitt.com/2025/04/12/how-i-made-a-useful-ai-assistant-with-one-sqlite-table-and-a-handful-of-cron-jobs

https://www.val.town/x/geoffreylitt/stevensDemo

## License

MIT

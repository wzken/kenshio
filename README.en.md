<p align="center"><img src="docs/assets/banner.png" alt="Kenshio · 栞汐" width="100%"></p>

<p align="center"><strong>A self-hosted AI assistant with long-term memory you can trace back to the conversation.</strong></p>

<p align="center">
  <a href="https://github.com/wzken/kenshio/releases/tag/v2.7.0"><img alt="Stable release 2.7.0" src="https://img.shields.io/badge/Kenshio-v2.7.0-117d79"></a>
</p>

<p align="center">
  <a href="README.md">简体中文</a> · English · <a href="docs/subsystems/updates.md">Updates</a> · <a href="docs/README.md">Documentation (Chinese)</a> · <a href="https://github.com/wzken/kenshio/issues">Issues</a>
</p>

**Kenshio** works in a browser on its own, or with multiple QQ (OneBot v11) and Telegram accounts. Bring a chat model and run the assistant on one machine. It stores memories in SQLite and does not need a separate database or vector service. The interface and detailed guides are primarily in Chinese.

[Preview a persona in a simulated group conversation](docs/changes/social-p15.md) before choosing an interaction style for a specific group. Preview runs locally in the browser, without sending messages, calling a model or granting permissions.

![WebChat with fictional demo data](docs/assets/webchat.png)

## Start with Docker Compose

> **[Kenshio v2.7.0 stable](https://github.com/wzken/kenshio/releases/tag/v2.7.0)** · For a non-container install, download `Kenshio-v2.7.0-full.zip` and [verify the signature and archive digest](https://github.com/wzken/kenshio/blob/v2.7.0/docs/changes/update-release.md). GitHub's Source code archives are not the complete distribution. The Compose steps below build from source.
>
> **Ledger schema 9 cannot be upgraded in place to [schema 10](docs/changes/memory-p7.md).** Both startup and update preflight reject incompatible data. Keep the old code and data together. Use a separate Compose project, empty data directory and fresh volumes for testing.

For a fresh Linux installation, use Git, Docker Engine and Compose v2 with `--wait` support. The default build downloads embedding weights and Python libraries. For a smaller image, see the [Slim option](docs/container.md).

```bash
git clone https://github.com/wzken/kenshio.git
cd kenshio
mkdir -p data plugins
sudo chown 1000:1000 data plugins  # skip if the container user already has write access
docker compose up -d --build --wait
docker compose logs bot
```

Alternatively, run `npm ci --legacy-peer-deps`, `npm run build:ui`, then `npm start` from the repository root using Node.js 22.18.0 or later. Local embedding weights and sandbox dependencies are separate for source deployments.

1. Open [http://127.0.0.1:5340](http://127.0.0.1:5340/) on the host. Unless a password is already configured, look for `Initial admin password generated` in the first startup log. Keep the log private. Change the password in **系统设置 → 常规与网络**. A nonempty `KENSHIO_WEBUI_PASSWORD` takes precedence on every startup.
2. Under **模型提供商** (model providers), add an OpenAI-compatible, Gemini, Anthropic or Ollama endpoint. Select **保存并探测** (save and discover), choose a model, then **加入所选** (add selected) and **设为主聊天模型** (set as primary). The bundled embedding model cannot generate chat replies.
3. Open **聊天** (chat) and send a test message. Remote providers may charge for requests. [QQ](docs/guide/platform-qq.md) and [Telegram](docs/guide/platform-telegram.md) are optional.

## What you can control

- **Memory:** Inspect a [memory graph](docs/assets/space-lens.png), check the source of a claim, correct it, or pause learning. WebChat does not write long-term memories by default. Enable **允许写入记忆** in the WebChat plugin and check that **读写与学习** is active under **记忆与媒体 → 记忆设置**. Memory mode changes take effect after a restart.
- **Models:** Choose [primary and fallback models](docs/assets/models.png) for six tasks, configure embeddings separately, and review token usage, cache hits and traces.
- **Tools:** Connect MCP services, schedule jobs, delegate tasks and retrieve files delivered in chat. Browsing a full workspace requires an explicit grant.
- **Plugins:** You can enable, configure and reload [20 extensions](docs/PLUGINS.md) individually. Images and full releases load official code from read-only `bundled-plugins/`. It updates with the application, not through plugin removal or rollback. User packages stay in `plugins/`; conflicting copies are reported and skipped, never migrated or deleted. Source checkouts still load from `plugins/`. Plugins run in the host process; install trusted code only.

## Before you deploy or upgrade

Check **系统设置 → 备份与诊断 → 版本与更新** (Settings → Backup and diagnostics → Version and updates) in the signed-in console. The version at the bottom of the sidebar and the update notice at the top right open the same details. Bot admins can also send `/update` for status or `/update check` to check now in a private chat with the bot on QQ (friends only) or Telegram.

By default Kenshio checks GitHub for stable releases and **notifies without installing**. Source and Docker deployments can check for updates but cannot switch versions from the app. Build a new checkout or replace the image on the deployment host. Only a managed Linux installation of the full release archive can enable automatic stable updates, and only with explicit host permission. The development channel is preview-only. See [update policies and checks](docs/subsystems/updates.md).

The console serves plain HTTP. Use an SSH tunnel or an HTTPS reverse proxy for remote access. Self-hosting does not prevent configured models and tools from receiving data. See the [security policy](.github/SECURITY.md).

Back up more than the SQLite database: configuration, WebChat history, media, plugins and workspace files are separate. Default Compose uses a named volume for workspaces. **No legacy migration is provided.** Verify a copy before replacing an installation. Online maintenance restores require matching build, source, revision, ledger and SDK identities. Old backups or images without a revision require manual review. SDK contract `3`, ledger schema `10` and application version `2.7.0` are independent.

[Architecture](docs/ARCHITECTURE.md) · [Plugin development](docs/guide/plugin-dev.md) · [Contributing](.github/CONTRIBUTING.md) · [MIT license](LICENSE)

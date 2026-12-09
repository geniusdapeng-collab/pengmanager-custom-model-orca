# PengManager Custom Model ORCA

A self-hosted publishing and GEO workspace. Review, publish and trace articles, visuals and videos in Chinese and English. The application, GEO SQLite database and optional native video runtime use independent data paths.

Use Node.js 24 and the pnpm version recorded in [package.json](package.json).

```bash
pnpm install --frozen-lockfile
PUBLIC_WEBSITE=1 pnpm start
```

Open `http://127.0.0.1:4346/en` or `/zh`. The workspace is at `/admin`. A new instance has no accounts, drafts, channels, submissions or GEO samples. Review the [.env.example](.env.example) and [deployment guide](docs/ALIYUN-DEPLOYMENT.md) before enabling HTTPS or an external integration.

Use [the native video quickstart](docs/CODEX-VIDEO-QUICKSTART.md) to install the optional runtime. Supply authorized custom characters for scenes with actors, or specify a scene without people. The agent guide is available through `node scripts/agent.mjs guide`.

Run `pnpm check`, `pnpm test`, `pnpm test:engines` and `pnpm smoke` for local checks. See [test profiles](docs/SOURCE-TEST-PROFILES.md) for the separate FFmpeg tests and disposable demo.

The application is licensed under [Apache-2.0](LICENSE). See [NOTICE](NOTICE) for upstream and bundled asset licenses.

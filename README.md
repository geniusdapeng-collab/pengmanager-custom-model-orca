# 鹏经理定制模型 ORCA

可自托管的内容与 GEO 工作台。编辑团队可登记账号、稿件、素材和发布证据，审阅后发布中英文文章、图文和视频。控制面、SQLite 观察库与本机视频运行时分别保存数据。

### 本机启动

需要 Node.js 24、[`package.json`](package.json) 固定的 pnpm。FFmpeg 用于视频后期。核心网页和 GEO 初次启动可以离线运行。

```bash
pnpm install --frozen-lockfile
PUBLIC_WEBSITE=1 pnpm start
```

内容站地址为 `http://127.0.0.1:4346/zh` 与 `/en`，工作台为 `/admin`。默认仅监听回环。首次启动的账号、文章、渠道、审核、投稿、GEO 查询与样本均为空。打开编辑工作台后，可从“账号”“目的地”“故事”添加运营资料。GEO 查询使用管理接口 `POST /api/geo/queries`，由应用同步进独立 SQLite。

### 运行配置

| 用途 | 配置 |
| --- | --- |
| 持久化 | `DATA_FILE` 默认 `var/custom-model-orca/state.json`；`GEO_ENGINE_DB` 默认位于其同级 `geo-engine/geo.sqlite` |
| 站点身份 | 首次启动时用 `PENGMANAGER_ORCA_PROFILE_FILE` 传入私有 JSON。支持 `publicName`、`englishName`、双语 `displayNameZh/En`、`bioZh/En`、`headline/englishHeadline`、`aliases` 与 `ownedUrlPrefixes` |
| 管理认证 | 使用 `node src/security/admin-auth.mjs hash-password` 从标准输入生成 `ADMIN_PASSWORD_HASH`。对外部署还需设置 `PUBLIC_ORIGIN` 与 `ALLOWED_HOSTS` |
| 签名新闻 | `PENG_NEWS_SITE_ORIGIN` 与本实例的 HTTPS `PUBLIC_ORIGIN` 一致后，站主管理员才能为已核对的目的地签发授权 |
| GEO 写作 | 通过 `GEO_ORCA_TOPICS_FILE` 提供有权使用的选题列表。每项有 `id`、`title` 和 `categories` |
| 定稿备份 | 由实例拥有者在已确认的本机目录启用。进程侧开关为 `ENABLE_FINAL_CONTENT_BACKUP=1` |

可从 [.env.example](.env.example) 复制配置到被忽略的 `.env`，再运行 `node --env-file=.env src/server.mjs`。对外启用 HTTPS 前核对[部署说明](docs/ALIYUN-DEPLOYMENT.md)。只为实际要运行的能力配置模型、目标平台和凭据。

### 原生视频和 Agent

```bash
node scripts/agent.mjs guide
node scripts/ai-workbench.mjs config --client codex
node scripts/video-doctor.mjs
```

请按[本机视频接入](docs/CODEX-VIDEO-QUICKSTART.md)安装独立 PostgreSQL 和锁定工具。本应用仅在显式启用时启动原生服务。ORCA 版的角色目录从空开始。视频可使用显式提供的授权角色，或明确指定无人场景。已审阅的开源字体及其许可证随包提供。

### 开发验证

```bash
pnpm check
pnpm test
pnpm test:engines
pnpm smoke
pnpm test:vendor
```

`pnpm smoke` 核对空库、认证、退出和 GEO。`pnpm demo` 在另一个回环端口启动合成夹具并在退出时清理临时目录。见[测试说明](docs/SOURCE-TEST-PROFILES.md)。[仓库改造方案](docs/ORCA.md)记录了状态边界和独立发布方式。

应用采用 [Apache-2.0](LICENSE)。嵌入引擎、依赖与字体保留各自的许可和署名，见 [NOTICE](NOTICE)。

# 本机测试

- `pnpm test` 运行主应用测试，包括账号与频道权限、编辑审批、新闻签名、旧状态迁移、GEO 和经公开许可筛选后的原生能力。
- `pnpm test:public` 运行精简的主应用入口检查，并列出选择的文件。
- `pnpm test:engines` 运行 GEO 核心和 API 回归。`pnpm test:vendor` 还需要本机 FFmpeg 和 ffprobe，用合成媒体覆盖封面、字幕、音频、构建产物和范围修订。
- `pnpm smoke` 经环回 HTTP 访问真正的空工作台，验证私有 API、启用密码后的登录、注销、独立 GEO 和落盘。
- `pnpm demo` 通过专用临时目录和回环进程运行合成数据。演示和回归夹具位于 `tests/fixtures`。
- 云部署工具的语法、包目录防护、代理和恢复用例通过 `python3 -m unittest discover -s deploy/aliyun -p 'test_*.py'` 运行。

所有已发布内容、账号绑定、新闻授权及外部费用应使用对应实例的实际回执验收。模拟平台、合成素材和离线测试只覆盖本地产物或代码行为。

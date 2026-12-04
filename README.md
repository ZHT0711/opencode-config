> [!NOTE]
> 本仓库已迁移到 [Codeberg](https://codeberg.org/skowosy/opencode-config)。后续更新请前往 Codeberg；此 GitHub 仓库归档保留历史。

# opencode-config

我的 [OpenCode](https://opencode.ai) 全局配置（OpenCode 2.3.0）。

## 内容

- `opencode.example.jsonc`：provider 配置，apiKey 已换成 `{env:...}` 占位。
- `plugins/auto-compact-turn-limit.ts`：中转站报「当前会话模型已回复 100 轮，达到上限」时，交给 OpenCode 内置的超长恢复自动 compact 并重试这一步（`/goal` 不会被暂停）；压缩请求本身被拒时改用纯文本历史重发。依赖默认的 `compaction.auto: true`。桌面端（V1）在会话因这个错误停下约 1 秒后自动 compact，再用原来的模型、变体和 agent 发一条继续消息；子 agent 会话不处理。日志写在 `~/.local/share/opencode/log/auto-compact-turn-limit.log`。
  - 遇到 `Access denied due to invalid subscription key or wrong API endpoint.` 也会自动重试，不压缩上下文。V2 使用内置重试钩子，间隔从 1 秒指数退避到最多 30 秒，仍受 OpenCode 最大尝试次数限制；桌面端（V1）空闲约 1 秒后用原模型、变体和 agent 发送继续消息，同一会话 2 分钟内最多自动重试一次，子 agent 会话不处理。这里只匹配这条错误，不会把所有鉴权错误都设为可重试；如果密钥或 endpoint 确实配置错误，仍需手动修正。

## 使用

```sh
git clone https://github.com/ZHT0711/opencode-config.git ~/.config/opencode
cd ~/.config/opencode
printf '*\n!README.md\n!opencode.example.jsonc\n!plugins/\n!plugins/*.ts\n!tests/\n!tests/*.mjs\n' > .git/info/exclude
cp opencode.example.jsonc opencode.jsonc
```

然后在 `opencode.jsonc` 里填入 apiKey，或者设置环境变量 `XINGCHI_API_KEY` 和 `XINGCHI_COPY_API_KEY`。

`.git/info/exclude` 是白名单：只有上面列出的文件会被 git 跟踪，`opencode.jsonc`、`service-prod.json` 等含密钥的文件不会被误提交。

## 测试

使用带 TypeScript 支持的 Node.js 22.13+ 运行 `node --test tests/auto-compact-turn-limit.test.mjs`，不调用真实模型接口。若系统 Node 提示 `ERR_NO_TYPESCRIPT`，请使用官方 Node.js 发行版。

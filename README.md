# opencode-config

我的 [OpenCode](https://opencode.ai) 全局配置（OpenCode 2.3.0）。

## 内容

- `opencode.example.jsonc`：provider 配置，apiKey 已换成 `{env:...}` 占位。
- `plugins/auto-compact-turn-limit.ts`：中转站报「当前会话模型已回复 100 轮，达到上限」时自动 compact；如果 `/goal` 因此被暂停，压缩完成后自动 `/goal resume`。日志写在 `~/.local/share/opencode/log/auto-compact-turn-limit.log`。

## 使用

```sh
git clone https://github.com/ZHT0711/opencode-config.git ~/.config/opencode
cd ~/.config/opencode
printf '*\n!README.md\n!opencode.example.jsonc\n!plugins/\n!plugins/*.ts\n' > .git/info/exclude
cp opencode.example.jsonc opencode.jsonc
```

然后在 `opencode.jsonc` 里填入 apiKey，或者设置环境变量 `XINGCHI_API_KEY` 和 `XINGCHI_COPY_API_KEY`。

`.git/info/exclude` 是白名单：只有上面列出的文件会被 git 跟踪，`opencode.jsonc`、`service-prod.json` 等含密钥的文件不会被误提交。

v0.1.2 聚焦一件事：**修回 ACP 引擎的前缀缓存**（[#1](https://github.com/zhuangzm/magpie-mistral-pool/issues/1)）。

## 变更

- 根因：`vibe-acp` 会把会话存储根派生出的插件路径（`<available-plugins>` 里的 `<path>`）写进子进程系统提示词。此前插件把 `session_logging` 关掉，CLI 只好每个子进程走 `mkdtemp` 随机临时目录，前缀哈希随子进程轮换，prompt cache 全 miss（issue 实测命中率从 ~97–98% 掉到 ~87–88%）。
- 会话存储根改为按 API key 哈希固定：`[session_logging]` 开启并写入 `save_dir = ~/.magpie-mistral-pool/<keyId>/sessions`，跨子进程稳定；`generate_titles` 保持关闭，不产生额外 LLM 调用。需要自定义就填 `options.sessionsDir`。
- 第二个随机源同样收敛：桥接 MCP server 名从每会话随机的 `magpie_<8hex>` 改为按 key 哈希派生的确定值，避免系统提示词与 `session/new` 报文再引入抖动。
- 隔离不受影响：运行时 `VIBE_HOME` 仍每会话独立、退出即清理；会话存储根只含 CLI 会话记录、不含凭证，多 key 之间按哈希互相隔离，并发子进程也不会互删文件。
- 为什么不采纳 issue 里的另外两个方案：CLI 渲染 `<available-plugins><path>` 没有开关，省不掉；共享整个 `VIBE_HOME` 会让并发子进程在退出清理时互删文件，不安全。
- 测试从 82 项扩到 84 项（新增存储根固定与确定性 server 名两组用例），全部走本地 mock，不消耗额度。

## 升级

```sh
magpie plugin update mistral-vibe
```

升级后新会话即享受稳定前缀；存量旧会话的第一次请求会因前缀更换 miss 一次，属预期。

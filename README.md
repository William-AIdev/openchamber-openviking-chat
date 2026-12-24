# openchamber-openviking-chat

OpenChamber 扩展：为 **OpenChamber 聊天会话** 提供按会话开启的 OpenViking 记忆抽取控制（默认关闭自动写入、保留召回；中途开启时自动补传本会话全部历史，后续按 OpenViking 配置阈值自动抽取）。

## 组成

- **聊天目录默认开关**：`~/.config/openchamber/chats/.openviking/config.json`（`capture.enabled: false`，`recall.enabled: true`）
- **本扩展**（纯本地服务，无 iframe、无额外依赖，免构建）：
  - **右侧 Work Status 区块**（`OpenViking 记忆`）：
    - **聊天目录 / 已设为按会话的目录**：折叠态显示状态与待抽进度（如 `未开启` / `已开启 · 13k/100k`），展开态提供「开启/暂停」开关与「立即抽取」按钮
    - **普通项目目录（插件托管）**：展开态提供项目级开关，关闭后写入 `~/.openviking/workspaces/<slot>.json`（非 git 普通目录写入 `.openviking/config.local.json`，均不改动仓库已跟踪文件），重启 OpenCode / 重载项目后切换为按会话开启模式，并支持一键「恢复自动」
  - **侧边栏会话标记**：仅对已开启自动抽取的会话显示 `quill-pen`（羽毛笔）图标及待抽进度 tooltip；关闭或暂停时不显示图标
  - **会话事件监听**：监听 `turn-finished` / `turn-failed`（增量同步队列中未传消息，已上传的不重复）、`session-archived`（归档时补同步并 commit）、`session-deleted`（清理状态与标记）
- **数据与状态**：
  - 状态文件优先存放在 OpenChamber 分配的 `OPENCHAMBER_SERVICE_DATA_DIR/openchamber-ov-chat.json`（未设置时回退到 `~/.openviking/state/openchamber-ov-chat.json`）
  - 启动时自动执行只读契约自检（区分「未安装插件 / 未找到数据库」与「上游升级导致的内部结构不兼容」，并缩短路径显示避免窄卡片截断），结果暴露在 `GET /self-check`；异常时服务不崩溃并在 Work Status 区块直接显示错误说明
  - 复用 `~/.config/opencode/plugins/openviking/` 的配置、过滤、消息构建、发送和锁逻辑，并从 `~/.local/share/opencode/opencode.db` 只读读取完整消息（含压缩前历史）

## 在其他机器上安装

### 1. 配置 OpenViking（推荐：即时单会话开关模式）

在 `~/.openviking/ovcli.conf` 的 `plugin.opencode` 中关闭官方插件自身的自动写入（不影响召回、Skill、MCP，也不影响 Claude Code / ZCode / DSH 等其他客户端）：

```json
{
  "url": "http://127.0.0.1:1933",
  "plugin": {
    "opencode": {
      "autoCapture": false
    }
  }
}
```

然后关闭聊天目录的默认自动写入（保留召回）：

```bash
mkdir -p ~/.config/openchamber/chats/.openviking
cat > ~/.config/openchamber/chats/.openviking/config.json <<'EOF'
{
  "version": 1,
  "capture": {
    "enabled": false
  },
  "recall": {
    "enabled": true
  }
}
EOF
```

启用该模式（并重启一次 OpenCode / OpenChamber）后，所有 OpenChamber 聊天与项目会话都由本扩展实时接管：**聊天默认关、项目默认开，任意单会话开关立即生效，无需重启**。

（若不设置 `plugin.opencode.autoCapture: false`，扩展仍兼容旧模式：聊天按会话开启，项目级开关写入 `workspaces/<slot>.json` 并在重载项目后生效。）

### 2. 安装本扩展

- **桌面端一键安装（点击链接自动拉起 OpenChamber 添加弹窗）**：

  `openchamber://extensions/install?url=https%3A%2F%2Fgithub.com%2FWilliam-AIdev%2Fopenchamber-openviking-chat.git`

  （或在终端运行 `open "openchamber://extensions/install?url=https%3A%2F%2Fgithub.com%2FWilliam-AIdev%2Fopenchamber-openviking-chat.git"`。）

- **手动添加**：打开 OpenChamber → **Settings → Extensions** → **Add**，填入公开仓库地址：

  - HTTPS：`https://github.com/William-AIdev/openchamber-openviking-chat.git`
  - 或本地开发目录路径

在弹窗中确认权限（本地服务、侧边栏标记、会话事件）后即可生效。

> 提示：`config.json` 对**新建或重载后**的聊天会话生效；前置依赖是目标机器已安装 OpenViking 的 OpenCode V2 插件且 OpenCode V2 数据位于 `~/.local/share/opencode/opencode.db`（也支持环境变量 `OPENVIKING_PLUGIN_ROOT` 和 `OPENCODE_DB_PATH` 覆盖）。

## 测试

```bash
npm test
# 带 @openchamber/sdk 做严格 schema 校验
OPENCHAMBER_SDK_DIR=/path/to/node_modules/@openchamber/sdk npm run test:sdk
```

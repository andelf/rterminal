# Refresh tabs 强制重绘设计

日期：2026-11-29
状态：已批准

## 背景与目标

浏览器客户端依赖 WebSocket 增量流绘制终端。PTY 事件在客户端不可见期间可能丢失，切回 tab 时画面会出现缺行、错位或残留；此时用户需要一个明确的「重新同步画面」入口。

右上角第二个按钮 `#refresh`（`Refresh tabs`）目前只调用 `refresh()`：重新拉取 `/tabs`、增删标签、对齐 active tab 和网格、重声明客户端归属。它不会主动拉取完整 ANSI 快照；WebSocket 只在建立连接时发送一次 snapshot，因此画面已经与服务端不一致时，点它通常不会修复。

目标：点 Refresh tabs 时，在原有同步之后，**强制**对当前 active tab 拉取一次完整快照并覆盖 xterm 画面，作为丢失增量事件后的手动恢复手段。

## 已确认的决策

1. 使用现有 HTTP `GET /tabs/:id/screen.ansi`，不新增服务端接口或 WebSocket 控制帧。
2. 无论 WebSocket 是否健康都执行强制重绘。
3. 复用 `poll()` 已有的快照获取/绘制逻辑，避免两套渲染路径。
4. 受既有 bystander（409）和认证（401）门禁约束；旁听页面不重绘。
5. 仅在用户点击 Refresh 时强制；1 Hz 的自动 `refresh()` 保持原行为，不增加全量快照频率。

## 架构与数据流

```
click #refresh
  └─ refresh()                       // 现有：同步 tab 列表、网格、客户端归属
       └─ fetchSnapshot(currentTab()) // 新增：GET /tabs/:id/screen.ansi
            ├─ 解析首字符 alt 标记 + 其余 ANSI
            ├─ IME 组合中 → 存入 tab.pendingPaint，结束后再画
            └─ paintSnapshot(tab, alt, ansi)  // 清屏重绘 + 光标归位 + 调试日志
```

`fetchSnapshot(tab)` 从 `web/client.js` 的 `poll()` 中提取；`poll()` 继续调用它，保持 HTTP 回退路径行为不变。Refresh 按钮的 click 处理改为 `Promise.resolve(refresh()).then(() => { const tab = currentTab(); if (tab) fetchSnapshot(tab); })`（`refresh()` 在已有同步进行中会提前返回 `undefined`），确保同步完成后针对最终 active tab 重绘。

## 组件变更

| 单元 | 变更 |
|---|---|
| `web/client.js` | 抽出 `fetchSnapshot(tab)`（`api` 请求、alt/ANSI 解码、组合门控、绘制、状态更新）；`poll()` 调用它；Refresh click 在 `refresh()` 之后调用它 |
| `web/index.html` | `#refresh` 的 `title` 改为说明「刷新标签并同步当前画面」；递增 client.js 的 `?v=` |
| `tools/check-refresh-repaint.js`（新增） | headless Chrome + stub API 回归检查：点击前后变更 `screen.ansi` 内容，断言 xterm buffer 更新 |

## 错误处理

- `api()` 统一处理 401（显示解锁层）与 409（旁听页面）：`fetchSnapshot()` 捕获并 `report()`，不显示误导性成功状态。
- 网络错误或空响应：只记录，不启动额外轮询循环；现有 WebSocket 回退逻辑不受影响。
- IME 组合中：沿用 `isCompositionInput(tab)` 判断，把快照放入 `pendingPaint`，`compositionend` 后再绘制，避免切断候选字。

## 测试计划

- 新增浏览器回归测试：stub `/tabs/:id/screen.ansi` 在点击 Refresh 前后返回不同可见文本；点击后断言当前 xterm 缓冲区包含新文本。
- 同一测试验证旁听状态（409）下点击 Refresh 不重绘、不抛错。
- 既有 `tools/check-focus.js`、`cargo check`、`cargo test` 保持通过；遵循 AGENTS.md 先编译后测试再声称完成。

## 非目标

- 不改变自动 1 Hz `refresh()` 的行为，不在每次轮询时拉全量快照。
- 不修改服务端 PTY/终端渲染逻辑，不增加 WebSocket 控制帧。
- 不自动修复所有丢失事件场景；这是用户主动触发的恢复入口。

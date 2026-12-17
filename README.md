# @mlusarkur/koishi-plugin-arknights-garrison

> 明日方舟「卫戍协议」战绩查询与渲染插件 —— **Koishi v4 + DSH 双端兼容**，支持干员头像渲染、森空岛扫码绑定、Puppeteer 优先出图与全链路本地日志。
>
> **欢迎提pr和is 企鹅群：1038464118**

---

## 核心特性

- **零额外 npm 运行时依赖**：仅使用 Node 内置模块 + 随包附带的 `qrcode-generator`（MIT），开箱即用。
- **Koishi + DSH 双宿主自动识别**：
  - **Koishi**：提供完整 Web Console 配置表单（`Config` Schema）、`查询战绩` / `绑定森空岛` / `解绑森空岛` 指令；检测到 `koishi-plugin-puppeteer` 时**优先复用 Puppeteer 渲染**，未安装或失败时自动回退本地 Chrome / Edge / Chromium（全面支持 Windows / Linux / macOS）。
  - **DSH**：完整保留 `arknights_garrison` 工具、HTTP 图片路由、系统提示词与 `qqCommand` OneBot WS 直连。
- **干员头像战绩长图（1200px）**：
  - 干员头像优先走鹰角官方 CDN（`web.hycdn.cn`，按精二状态优先 `#2` 并自动回退 `#1`），缺失时无缝回退 **PRTS Wiki** 媒体源（`media.prts.wiki`），全部图标与头像本地磁盘缓存 30 天；
  - 头像下方居中展示干员名称（自动适配长名防截断），左上角等阶星级、右上角装备图标、右下角「精锐」徽章。
- **全链路日志生成流**：
  - 每次查询分配独立 8 位 `traceId`，串联鉴权、角色绑定、战绩接口、静态资源加载、渲染与消息发送全阶段耗时；
  - 同步输出到宿主日志（Koishi `ctx.logger` / 控制台）并按天轮转写入 `<dataDir>/logs/YYYY-MM-DD.log`（默认保留 14 天，所有 `token` / `cred` / `sign` / `access_token` 自动脱敏）。

---

## 在 Koishi 中使用

### 安装与发布
- 在 Koishi 插件市场搜索 `@mlusarkur/koishi-plugin-arknights-garrison` 安装，或发布前执行：
  ```bash
  npm publish --access public
  ```
- 推荐同时启用 `puppeteer` 插件（可选服务，未安装也会自动调用本机 Chrome / Edge / Chromium）。

### 指令列表

| 指令 | 别名 | 说明 |
| :--- | :--- | :--- |
| `查询战绩 [mode]` | `卫戍战绩`、`garrison` | 查询当前账号最近战绩并渲染长图；`mode` 可传 `单人`/`联机`/`single`/`multi` |
| `查询战绩.绑定` | `绑定森空岛` | 生成或检查森空岛扫码绑定二维码；加 `-f` 强制刷新重绑 |
| `查询战绩.解绑` | `解绑森空岛` | 解除当前账号的本地森空岛绑定 |

主指令常用选项：
- `-l, --limit <1-10>`：展示最近几场，默认 `6`
- `-m, --mode <all|single|multi|单人|联机>`：筛选对局模式
- `-u, --uid <uid>`：指定明日方舟角色 UID
- `-a, --activityId <id>`：指定活动 ID 或版本 ID
- `-t, --text`：仅返回文字摘要不出图
- `-r, --refresh`：忽略资源缓存重新拉取

### 扫码绑定流程
1. 未绑定时发送 `查询战绩`（或 `绑定森空岛`），机器人会直接发送森空岛扫码登录二维码；
2. 使用森空岛 App「扫一扫」并在手机上确认；
3. 再发一次 `查询战绩`，自动完成绑定（写入 `bindings.json`，权限 `0600`）并在本次直接返回最新战绩图。
4. 二维码超过 100 秒未扫或失效（102）时，重发指令会自动换新码。

---

## 日志生成流与排查

- **宿主日志**：在 Koishi 中自动接入 `ctx.logger('arknights-garrison')`，直接在 Koishi 控制台「日志」页可见。
- **本地按天日志文件**：默认写入 `<dataDir>/logs/YYYY-MM-DD.log`（默认保留 14 天，超期自动清理）。
- **日志格式示例**：
  ```text
  2026-12-18 01:40:12.345 [INFO ] [a1b2c3d4] [koishi.onebot] 请求开始 {"userKey":"123456","mode":"all","render":true}
  2026-12-18 01:40:12.820 [INFO ] [a1b2c3d4] [skland.auth] 森空岛登录鉴权成功 {"durationMs":475,"userId":"..."}
  2026-12-18 01:40:13.210 [INFO ] [a1b2c3d4] [render.assets] 静态图片资源加载完成 {"durationMs":180,"icons":12,"avatars":27,"prtsFallbacks":0,"diskHits":39}
  2026-12-18 01:40:13.950 [INFO ] [a1b2c3d4] [render.puppeteer] Koishi Puppeteer 渲染完成 {"durationMs":710,"width":1200,"height":1588,"bytes":451200}
  ```
- 查询出错时，若开启 `showTraceOnError`（默认开启），回复末尾会附带 `（排查编号：a1b2c3d4）`，可直接按该 `traceId` 在日志文件中过滤定位全过程。
- 如需查看每个接口与每张资源的详细拉取过程，可将配置项 `log.level` 调整为 `debug`。

---

## 在 DSH 中使用

保留完整 DSH 工具与配置兼容：

- 工具名：`arknights_garrison`（参数：`qq`、`uid`、`limit`、`mode`、`activityId`、`render`、`refresh`）
- HTTP 图片路由：`GET /api/arknights-garrison/file/<文件名>`
- 凭证目录：默认 `~/.dsh/worlds/default/skland`（Koishi 下若该目录不存在，则默认保存在 `<dataDir>/skland`）
- QQ 指令直连：可在 `cordis.patch.yml` 中配置 `qqCommand.enabled: true` 与 `qqCommand.accountId`（在 Koishi 中请保持关闭）

---

## 数据来源与反馈

- 森空岛（skland）接口：`garrison/info`、`garrison/resource`、`game/player/binding`
- 鹰角通行证扫码接口：`gen_scan/login`、`scan_status`、`token_by_scan_code`
- 干员头像：鹰角官方静态资源 CDN（`web.hycdn.cn`）+ PRTS Wiki 媒体源（`media.prts.wiki`）自动兜底
- 接口字段参考 [Skland_API](https://github.com/Mlusarkur/Skland_API)
- **欢迎提pr和is 企鹅群：1038464118**

# dsh-arknights-garrison

明日方舟「卫戍协议」战绩查询 DSH 插件：读取森空岛签到插件的绑定凭证，实时查战绩，并用 Chromium 渲染一张 1200 宽的战绩长图。

在 QQ 里收到指令「查询战绩」时：自动按发消息的 QQ 查森空岛绑定；没绑定就发二维码引导扫码绑定（和森空岛签到共用 `bindings.json`）；绑定后查最新战绩，图直接发到当前 QQ 会话。

除了让模型调用工具，插件还可以开启 **QQ 指令直连**（配置项 `qqCommand`）：插件自己连机器人账号的 OneBot WebSocket，私聊和群里 @ 机器人的消息都会监听；去掉 @ 和空白后整条消息等于「查询战绩」时直接查询并把二维码/战绩图发回（群里会 @ 发送者），不经过模型，因此不会带出人格化回复。

## 工具

`arknights_garrison`

| 参数 | 说明 |
| --- | --- |
| `qq` | 用哪个 QQ 的森空岛凭证（`bindings.json` 的 key）；只在网页/脚本里生效，QQ 对话里自动用发言人 QQ |
| `uid` | 明日方舟角色 UID；不传用该凭证绑定列表里的第一个角色 |
| `limit` | 图里展示最近几场（1–10），默认 6 |
| `mode` | `all` / `single` / `multi` |
| `activityId` | 卫戍协议活动 ID 或版本 ID，默认用最新活动 |
| `render` | 是否出图，默认 `true`；`false` 只返回文字摘要 |
| `refresh` | 忽略资源缓存（默认缓存 6 小时）重新拉取 |

返回的工具结果带 `attachments`（PNG 图片，扫码时是 GIF 二维码）和文字摘要；图片也会保存在 `dataDir/out/`。

## QQ 指令与绑定

- 模型方式：听到「查询战绩」（或「查一下战绩」）即调用本工具，模型把工具结果整理给用户。
- 直连方式（`qqCommand.enabled: true`）：插件用机器人账号的 OneBot 配置连上 WS，监听私聊消息和群里 @ 机器人的消息；把 @、空白和句末标点去掉后等于 `查询战绩`（可带前导 `/`）就触发。群里必须 @ 机器人，只发文字不触发。触发时不带会话身份调用工具的 `execute({ qq: 发送者QQ })` → 结果由图 / 二维码 / 失败文字组成 → 私聊用 `send_private_msg` 发回发送者，群聊用 `send_group_msg` 发回群并 @ 发送者。全程不经过模型；同一账号的多个指令串行处理，断线 3–30 秒重连。触发消息里 `message` 数组的 `text` 段、字符串/CQ 码形式的 @ 和文本都能识别。
- 没有绑定森空岛：工具会生成森空岛扫码登录二维码（内容来自鹰角通行证扫码接口），把二维码图发到当前 QQ 并给文字扫码步骤。
- 扫码确认后，在同一个 QQ 再发一次「查询战绩」：工具查扫码状态、换 token、写进共用绑定表 `bindings.json[QQ]`，然后同一次调用里继续查战绩。
- 二维码/扫码状态在 `dataDir/pending-skland.json` 里按 QQ 记录，15 分钟内有效；扫码状态每轮都会实时向鹰角查询。实测 `scan_status` 要到约 3 分钟才返回 102（已失效），但 App 侧二维码更早就不能扫了，所以超过 100 秒仍未扫的旧码，再发「查询战绩」时会直接换一张新码；已扫待确认（101）或已确认（0）的码优先走绑定，不会被换掉。
- 直连方式发图：先试 `imageUrl`（HTTP 图片路由），失败改 base64 图片，再失败发文字；再失败只把错误写日志。模型方式仍保留原有 `pushImageToOneBot` 的 `[[img:<URL>]]` 兜底。

## 凭证

默认从 `~/.dsh/worlds/default/skland/` 读取：

- QQ 对话里：按发言人 QQ 读 `bindings.json` 里的 `token`；没绑定走扫码绑定；
- 网页/脚本里传了 `qq`：`bindings.json` 里该 QQ 的 `token`；没绑定同样返回二维码；
- 都没指定：先读 `token.json`，没有则用绑定表里唯一的账号。

凭证不会写进工具结果、日志或图片；扫码绑定写回 `bindings.json` 时保留其它账号并保持 600 权限。

## 配置

`cordis.patch.yml` 里可覆盖：

- `sklandDir`：森空岛凭证目录，默认 `~/.dsh/worlds/default/skland`
- `dataDir`：缓存、扫码状态和输出目录，默认 `~/.dsh/arknights-garrison`
- `chromePath`：Chromium 路径；不填时自动在 `~/.cache/ms-playwright`、系统路径里找
- `publicBaseUrl`：拼 QQ 图片链接用的公网地址（如 `http://10.2.0.12:8083`）；不填用 `ctx.webServer.getOrigin()`
- `oneBotConfig`：指定 OneBot 配置文件（读 `httpServers` 和 `wsServers`）；不填按机器人 QQ 号在 `~/snowluma*/data/config/onebot.json` 里探测
- `qqCommand.enabled`：开启 QQ 指令直连，默认 `false`
- `qqCommand.accountId`：机器人 QQ 号（要监听哪个 OneBot 账号，例如 `'1362216081'`）
- `qqCommand.command`：触发指令，默认 `查询战绩`
- `qqCommand.wsUrl` / `qqCommand.accessToken`：可选，覆盖 OneBot 配置里的 WS 地址/令牌；不填用配置里的 `wsServers`（令牌走 query `access_token`）

HTTP 图片路由：`GET /api/arknights-garrison/file/<文件名>`（`<dataDir>/out`、`<dataDir>/qr` 里的随机文件名，不鉴权、`no-store`），只允许 GET/HEAD。

## 渲染

- 只依赖 Node 内置模块和本机 Chromium，不引入额外 npm 包；二维码用随插件附带的 `qrcode-generator`（MIT，`vendor/`）；
- 模板固定高度（每场 168px + 10px 间距），先按模型计算高度再截整页；
- 队伍/盟约图标、装备图标和玩家头像会下载到 `<dataDir>/cache/img/` 缓存 30 天；
- 干员卡不用干员立绘（森空岛公开资源里没有干员头像），用职业配色 + 等阶星 + 名字 + 装备图标展示。

## 数据来源

森空岛（skland）接口 `garrison/info`、`garrison/resource`、`game/player/binding`；扫码登录走鹰角通行证 `gen_scan/login`、`scan_status`、`token_by_scan_code`。接口字段参考 [Skland_API](https://github.com/Mlusarkur/Skland_API)。

# local-workbuddy-native

WorkBuddy 的原生面板插件：**国内版与国际版分两套**，各有各的账号、积分、签到与成长，互不影响、同时生效；设置与账号池共用一套。

纯 JavaScript，零 npm 依赖，不起子进程。给 **iOS 的 dsh-go App（App 1.9.2 / DSH 0.3.0-rc.1 / Node 24）** 写的，桌面端同一套 DSH 也能跑。

## 三个面板

| 面板 | 内容 |
| --- | --- |
| WorkBuddy 国内版 | `codebuddy.cn` 那边的账号：剩余/已用积分、积分包、签到、成长、本区账号 |
| WorkBuddy 国际版 | `workbuddy.ai` 那边的账号：同上，完全独立 |
| WorkBuddy 设置 | 三个自动开关 + 两个版本所有账号的池内开关 + 跑一次池内任务 |

两个版本各自有四个按钮：刷新、签到、领成长奖励、设置。设置是共用的：开关一开，两边的号都按同一套规则跑，但各自的积分与连签分开算。

## 装法

把 `local-workbuddy-native-0.3.0.tgz` 传到手机，在 dsh-go 里按常规第三方插件方式安装，然后重启一次引擎。

`cordis.patch.yml` 只做一件事：把 `local-workbuddy-native` 插进插件列表。不写宿主的 `package.json`、`cordis.patch.yml`、`ui.json`。

## 它读哪些文件

凭据只读，不改：

- `$DSH_HOME/profiles/web/.dsh-workbuddy-connect/accounts/cn/<uidHash>.json` —— 国内版账号
- `$DSH_HOME/profiles/web/.dsh-workbuddy-connect/accounts/global/<uidHash>.json` —— 国际版账号
- 各自的 `active.json` —— 该版本的当前号（`{version:1, uidHash}`），**两个版本各一个，互不覆盖**
- 老布局兜底：`profiles/web/.dsh-workbuddy-connect/.workbuddy-auth.json`（以及 `state/` 子目录、`$DSH_HOME/.dsh-workbuddy-connect/`），只有一个号时用

`uidHash` = `sha256('workbuddy-account:'+uid)` 前 16 位十六进制。放错目录的账号会被忽略（不会拿国际号去打国内接口）。

自己只写两个文件：

- `accounts/<版本>/active.json` —— 你点「切换」时写，只写该版本那一个
- `accounts/<版本>/<uidHash>.json` —— **不写**。续期拿到的新 token 只放内存，0.3.16 的 CredentialStore 是这份文件唯一的写者
- `$DSH_HOME/dsh-go/local-workbuddy-native/settings.json` —— 开关、「今天做过了」的记录、以及面板上次选中的号

token、refreshToken、完整 uid 不显示、不打日志、不进 toast。

## 它调哪些接口

路径两个版本一样，只是 base 不同：

| 版本 | 计费/成长 base | 续期 base |
| --- | --- | --- |
| 国内版 | `https://www.codebuddy.cn` | `https://copilot.tencent.com` |
| 国际版 | `https://www.workbuddy.ai` | `https://www.workbuddy.ai` |

| 用途 | 请求 |
| --- | --- |
| 积分包 | `POST /v2/billing/meter/get-user-resource` |
| 签到状态 | `POST /v2/billing/meter/checkin-activity-status`（404/405 回退无 `/v2`） |
| 每日签到 | `POST /v2/billing/meter/daily-checkin`（同上回退） |
| 成长连签 | `GET /v2/activity/growth/streak` |
| 领成长奖励 | `POST /v2/activity/growth/redeem`，体 `{tier, client_token}` |
| 登录续期 | `POST /v2/plugin/auth/token/refresh`，头 `X-Refresh-Token` + `X-Auth-Refresh-Source: workbuddy` |

写请求只有两类：签到、领成长奖励。积分永远是只读查询；续期只发请求不落盘。

## 面板显示什么

顶部一行两个数字：**剩余积分 / 已用**，小字是昵称与总量；下面是积分包列表（包名、剩多少/总额、到期日）；再往下是签到一句话、成长一句话、本区池概况、本区账号列表（点一行切号）、最后更新时间；底部四个按钮。

设置面板：三个开关各一行（右侧开/关），下面两个版本所有账号各一行（`参与` / `停用`，副标题标了国内/国际），底部「跑一次池内任务」。

## 三个开关

1. **每天自动签到** —— 引擎活着时每 30 分钟扫一遍池内所有号（两个版本一起）：先读状态，今天没签才发签到请求，签完记进 `settings.done.checkin`，同号当天不重复领。启动后 20 秒先跑一次。
2. **自动兑换成长奖励** —— 每个号读连签档位，只领 `tier_*_status === "available"` 的 7d / 14d / 28d，locked 跳过；每号每天记一次。
3. **自动刷新即将过期的登录** —— 距 `expiresAt` 不足 5 天才发续期请求，新 token **只换在内存里，不写回 `<uidHash>.json`**：`@sixzjd/dsh-workbuddy-connect` 自己的 CredentialStore 也会刷同一个文件，两边同时写会互相覆盖、甚至把对方刚刷出的 refreshToken 作废。默认关闭；刷新失败不影响内存里的旧 token。

## 已知限制

- **账号池不做按请求换号**：面板能切当前号、能把号移出池，但「某次请求失败就换下一个号」要接管模型请求通道，纯面板插件碰不到。
- **不伪造「今日活跃」**：上游是靠 ACP 会话每个号发一条对话来点亮，会扣积分；手机上正常聊一句本来就点亮了，插件不再额外烧积分。
- **token 过期不会自动救场**（除非打开第 3 个开关），只提示重新登录。
- **切号后可能要重启引擎**：插件只改对应版本的 `active.json`，已在跑的模型通道不会自动重连。
- **签到走 UTC+8 日界**，跨零点那 30 分钟内的记录可能算到第二天，跟上游一致。
- 请求超时 12 秒；积分快照缓存 5 分钟；池内批量任务每号之间隔 600 毫秒。
- **没跑过官方 checker**（开发机上没有 `~/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs`），验收是自建 harness 造的 7 个场景跑真实接口：国内多账号、国际真实账号、两版并存、续期失败、未登录、token 过期、损坏文件与放错目录。

## 字段名和需求文档不一致的地方（以实际响应为准）

- 积分包到期时间：`ExpiredTime` 实测是空串，真正的到期日在 `CycleEndTime`（如 `2027-01-10 10:43:02`）。按 `ExpiredTime → PackageEndTime → CycleEndTime` 依次取。
- 包名在 `PackageName`（国内「Buddy AI个人拉新权益包」，国际「权益赠送包」），不是 `DealName`。
- 额度必须用 `CycleCapacitySize` / `CycleCapacityRemain` / `CycleCapacityUsed`（及 `*Precise`）：月周期包用总量口径会把已花额度又算成剩余。按周期口径汇总与官方 `TotalCredits` 对得上。
- 积分包数据实际在 `data.Response.Data.Accounts`，`data.Accounts` 常为空，两种都兼容。
- 签到 `code:10001` 按 `msg` 分流：`未开启|已过期|no.?campaign|not.?active|inactive` 算「没有活动」，其余算「今天已签」。
- 国际版同一套路径直接可用，无需改名（实测 4 个包、签到连续 2 天）。

## 目录

```
local-workbuddy-native/
├── package.json        清单 + dshGo 面板声明（国内版、国际版、设置）
├── cordis.patch.yml    只插自己，不动宿主文件
├── lib/index.js        全部逻辑，单文件
└── README.md
```

## 0.3.0 改了什么（按测试反馈）

- 续期不再写账号文件，只换内存里的 token（P0）。
- 切号改走慢活通道（`pending` + 25 秒超时），不再卡在 3 秒窗口里联网（P0）。
- 图标名回到白名单：`gift` → `star`，`back` → `reply`，`play` → `check`，清单里国际版图标 `globe` → `coin`（P0）。
- 签到 / 领成长 / 池内任务入口加防重，连点不会并发（P1）。
- 池内领奖只有真领到才记「今天做过」，不再谎报「已领奖」（P1）。
- 首帧不再闪「这个版本还没有账号」，改成「正在读取…」（P1）。
- 请求头按版本取默认域与语言：国内 `zh-CN` / `www.codebuddy.cn`，国际 `en-US` / `www.workbuddy.ai`（P1）。
- profile 不写死 `web`：优先 `DSH_PROFILE_DIR`，其次 `DSH_PROFILE`，最后 `web`（P1）。
- 成长档位状态放宽到 `available / claimable / unlocked`；切号时不再顺带重拉成长（P2）。
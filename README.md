# dsh-go-registry

iOS dsh-go 的插件分发源。静态 npm 兼容 registry，包体走 `raw.githubusercontent.com` 直链（HTTPS、无凭据、无 query/fragment），供 dsh-go 手机端按包名安装。

## Registry 地址

```
https://raw.githubusercontent.com/sudq666/dsh-go-registry/main/registry
```

国内网络访问 raw 不通时，可换成 jsDelivr 镜像的同一个目录：

```
https://cdn.jsdelivr.net/gh/sudq666/dsh-go-registry@main/registry
```

（镜像只影响 packument 的读取；`dist.tarball` 仍指 raw。若手机拉 tarball 也被墙，把 packument 里的 `dist.tarball` 改成 `https://cdn.jsdelivr.net/gh/sudq666/dsh-go-registry@main/registry/v/<版本>/<包名>-<版本>.tgz` 即可。）

## 已有包

| 包名 | 最新版 | 说明 |
| --- | --- | --- |
| `local-workbuddy-native` | 0.3.0 | WorkBuddy 原生面板：国内版 / 国际版 / 设置，纯 JS，零依赖，不起子进程 |
| `dsh-parallax-fixed` | 0.1.4 | dsh-parallax 的 DSH 0.3.0 兼容修复版（`@deepseek-ai/dsh-session-store` 导入）；模块标识统一为 `dsh-parallax-fixed`（bundle patch 的 id/name、`export const name`、`RECORD` 记录命名空间），权限预设名单改读 `permissionPresets.catalog().options[].value`；`peerDependencies={}`；裸包名 `install_bundle` 分发，packument 版本对象与 tgz 内 `package.json` 逐字段一致 |

发布时已核对：`dist.integrity`（sha512）与 `dist.shasum`（sha1）和本机 tgz 一致，解包后的 `lib/index.js` 与本机逐字节相同（sha256 `2ca1b8c5…2946`）。

### dsh-parallax-fixed 版本记录

- `0.1.4`（2026-12-19，latest）：修复 iOS 激活阻断与运行期 bug：① 把漏改的模块标识统一为 `dsh-parallax-fixed`——`cordis.patch.yml` 的 `id`/`name`、`src/dsh.js` 的 `export const name`、插件记录命名空间 `plugin:dsh-parallax-fixed/v1`；② `peer_delegate` 改用 `permissionPresets.catalog().options.map(o => o.value)` 判断合法预设（移除 iOS 0.3.0-rc.1 不存在的 `presets.names`），带 `permission` 的委派不再误报 Unknown permission preset。六个工具与其余运行逻辑未改；Windows DSH 0.3.0-rc.4 隔离 profile 实测激活、6 工具、`/peer`、`/peers` 与带 permission 的委派校验通过。
- `0.1.3`（2026-12-19）：`package/package.json` 与 packument 的 `peerDependencies` 均为空对象 `{}`（OHOS 安装器实测要求 object，`null` 被拒）；运行代码与 0.1.1 逐字节一致，其余 9 个文件未动。
- `0.1.2` / `0.1.1`：2026-12-19 就地修正同一字段为 `{}` 并重打包，tgz 字节、`dist.integrity`、`dist.shasum` 同步更新。两版此前因 `peerDependencies: null` 无法在 iOS 激活，请改用 `0.1.4`。

## 结构

```
registry/
  <包名>                 # npm packument（dist-tags + versions + dist.tarball/integrity/shasum）
  v/<版本>/<包名>-<版本>.tgz
import/
  sha256.txt             # 期望的 tgz 哈希
  parts/*.b64            # tgz 的 base64 分卷（字面安全，GitHub 只收文本）
tools/make-packument.mjs # 生成 packument
```

## 发新版

1. 本地 `npm pack` 出新 tgz，取 `sha256`，转 base64 后分卷（每卷 ≤ 6400 字符）。
2. 覆盖 `import/parts/p*`，改 `import/sha256.txt`。
3. push 到 `main`（或手动 dispatch `import-plugin`）：工作流拼回 tgz → 校 sha256 → 解包读 `package.json` → 放入 `registry/v/<版本>/` → 重生 packument → 自动 commit。
4. 手机端按包名 + 新版本号安装。

早期版本试过让工作流直接 `curl` 外部直链，但 GitHub runner 拉不到国内 CDN，改成“字节先进仓库、不再依赖外部下载”。

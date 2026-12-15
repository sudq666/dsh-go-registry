# dsh-go-registry

iOS dsh-go 的插件分发源。静态 npm 兼容 registry，包体走 `raw.githubusercontent.com` 直链（HTTPS、无凭据、无 query/fragment），供 dsh-go 手机端按包名安装。

## Registry 地址

```
https://raw.githubusercontent.com/sudq666/dsh-go-registry/main/registry
```

## 已有包

| 包名 | 最新版 | 说明 |
| --- | --- | --- |
| `local-workbuddy-native` | 0.3.0 | WorkBuddy 原生面板：国内版 / 国际版 / 设置，纯 JS，零依赖，不起子进程 |

## 结构

```
registry/
  <包名>                 # npm packument（dist-tags + versions + dist.tarball/integrity/shasum）
  v/<版本>/<包名>-<版本>.tgz
```

## 发新版

1. 把新 `.tgz` 传到一个匿名可下的 HTTPS 直链（无 query 无 fragment）。
2. 改 `import/source.txt`（直链）与 `import/sha256.txt`（`sha256sum` 的 hex）。
3. push 到 `main`，`.github/workflows/import.yml` 会校验哈希、解包读 `package.json`、放到 `registry/v/<版本>/` 并重生 packument，然后自动 commit。
4. 手机端按包名 + 新版本号安装。

`import.yml` 只认 `import/**` 和工作流自身的 push，自动 commit 带 `[skip ci]`，不会自己触发自己。

# 开发与验证

[返回项目首页](../README.md) · [数据维护](DATA.md) · [线上核验](AUTO_REVIEW.md) · [FC 部署](FC_COLLECTOR.md)

## 先选运行方式

| 目标 | 在仓库根目录操作 | 数据从哪里来 |
| --- | --- | --- |
| 离线看页面 | 直接打开 [index.html](../index.html) | 随仓库下载的 JS 快照 |
| 本地改页面 | 运行 `npm run preview`，访问 [本地预览](http://127.0.0.1:4173/) | 先用 JS 快照，再检查本地服务器的 JSON |
| 提交前跑检查 | 按下方步骤准备环境，执行完整检查 | 固定样本、仓库快照和构建产物 |
| 判断官网能否访问 | 运行下方的联网检查 | 请求真实网站，不写价格文件 |

本地预览不会更新仓库中的数据。修改文件后刷新页面，用 Ctrl+C 停止服务。端口被占用时，可在启动前设置 `$env:BESFUEL_PREVIEW_PORT = '4174'` 并访问相应端口。

## 第一次运行完整检查

与 [CI](../.github/workflows/ci.yml) 对齐时，使用 Windows、Node.js 22、Python 3.12、Windows PowerShell 和 Edge。使用其他 Chromium 浏览器时，把环境变量 `BROWSER_PATH` 设为可执行文件的完整路径。

在同一个 PowerShell 窗口中运行以下命令。虚拟环境和诊断文件都保存在仓库外，激活只影响当前终端。

```powershell
npm ci --ignore-scripts
$work = Join-Path $env:TEMP ("besfuel-check-" + [guid]::NewGuid().ToString("N"))
python -m venv "$work\venv"
$env:Path = "$work\venv\Scripts;$env:Path"
python -m pip install --only-binary=:all: --require-hashes -r scripts/review-requirements.txt
node scripts/ci-checks.cjs all "$work\diagnostics"
```

最后一条命令会依次执行下面两组检查。任一步失败，后续步骤会跳过。查看 `$work\diagnostics\checks.json` 和同目录下的日志定位首个失败步骤。再次运行时可只选 `unit` 或 `site`，并指定新的日志目录。构建会写入仓库的 `public/` 目录。

| 阶段 | 检查内容 | 单独运行 |
| --- | --- | --- |
| `unit` | Node 业务测试 | `npm test` |
| `unit` | PDF、Word、Excel 等附件解析 | `python -m unittest discover -s tests -p "*_test.py"` |
| `unit` | 广东更新失败保护 | `npm run test:updater` |
| `site` | 油价和原油的 JSON、JS 副本一致性 | `npm run validate:data` 和 `npm run validate:crude` |
| `site` | 校验数据并打包，检查构建后的页面 | `npm run build`，再将 `BESFUEL_SITE_DIR` 设为 `public` 并运行 `npm run smoke` |

测试用 [独立快照](../tests/helpers/snapshot.cjs) 和 [固定样本](../tests/fixtures/) 重现异常。站点校验直接检查仓库快照。修改解析器时建议同时覆盖正常公告、格式变化和拒绝更新的情形，并断言失败不会改写历史或核对日期。

## 联网检查与更新

- `npm run check:sources` 只读检查地区自动来源和公告监测器。网络受限时可能非零退出，详见[来源健康检查](SOURCE_HEALTH.md)。
- `npm run update:crude -- --check` 只读检查原油行情。选择单一来源、代理与备用行情口径见[原油来源与自动切换](CRUDE_SOURCES.md)。
- `npm run update:regions`、`npm run check:monitors` 和 `npm run update:crude` 可能修改本地快照或核对日期。地区脚本各自只覆盖部分来源，完整发布流程见[自动核验](AUTO_REVIEW.md)。

## 从一次线上异常查起

向 `codex/**` 推送或向 `main` 发起 PR 时，[离线验证工作流](../.github/workflows/ci.yml)会运行完整检查。向 `main` 推送则触发[采集与发布](../.github/workflows/pages.yml)，还会运行广东采集、合并 FC 快照、核对预测和原油、提交有变化的数据并部署 Pages。工作流在采集前运行单元检查，采集后运行完整检查，通过后才会发布。

发生异常时，从 [#22](https://github.com/BensonLaur/BesFuel/issues/22) 或 [Pages 运行列表](https://github.com/BensonLaur/BesFuel/actions/workflows/pages.yml) 找到对应的运行，查看当次已生成的产物。

| 产物 | 要核对的内容 |
| --- | --- |
| `fc-regions` | `fc-regions.json` 中的 FC 版本、采集时间和各官网首次请求结果 |
| `automatic-review` | `automatic-review.json` 中各地区的 `ok`、`needsReview`、`recovery`，以及 `market-forecast.json` 中的窗口与估算检查 |
| `ci-diagnostics-<attempt>` | 失败命令、日志、检查前后的输入快照和可用的原始证据 |

例如，FC 访问山东官网失败时，先看发布报告中的 `shandong`。如果 `recovery.attempted` 为真、`transport` 为 `GitHub`，且核验成功、无需复核，说明发布端已从政府网站补采。再看 `sinopec-shandong` 是否同价。企业报价比对通过和政府公告补采成功是两项独立结果。

## 离线重放 FC 快照

准备同一次运行的 `fc-regions.json` 和采集前的 `data/prices.json`。后者可从该次运行的提交或诊断产物中的 `before/input/prices.json` 取得。下面假定两个文件已分别保存到 `$work` 下，第二个文件命名为 `prices-before.json`。

```powershell
node scripts/replay-fc.cjs "$work\fc-regions.json" "$work\prices-before.json" "$work\replay"
```

输出位置必须在仓库外，且不存在或为空。[重放脚本](../scripts/replay-fc.cjs)使用隔离副本，在快照生成时刻检验时效，执行前后检查，验证重复导入结果一致以及旧价不能覆盖新价。脚本不修改工作区数据，也不会发布。

离线重放只检验已保存证据能支持的地区处理步骤，不发起实时官网补采，也不重新获取全国估算和原油行情。要确认线上是否已经恢复，请回到该次发布报告。

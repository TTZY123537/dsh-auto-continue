# dsh-auto-continue（自动续跑监控）

`dsh-auto-continue` 是 [DeepSeek Harness（DSH）](https://dshmarket.com) 的原生插件：宿主 Node 半包 + 浏览器 client 半包，纯 ESM JavaScript，无构建步骤。它**默认自动监控所有用户会话**——新建会话即自动纳入监控，无需手动开启；一旦本轮运行以错误或非预期中断结束，插件按指数退避自动触发「继续生成」，并在左侧栏面板按会话名称展示监控记录。

## 功能

- **默认自动监控所有用户会话**：所有非 `subagent` 的用户会话（含刚创建、尚未发送消息的 blank 会话）自动进入监控；插件启动时立即扫描现有会话，并按 `scanIntervalMs`（默认 500ms）周期扫描新会话。
- **「正在监控中」徽标**：发送消息后，会话头部右上方显示绿色脉冲徽标；左侧栏会话行尾显示绿色圆点；会话菜单显示「自动续跑监控：已开启」。
- **失败自动续跑**：本轮以 `error`（如 `DeepSeek Messages transport failed`）或进程中断（`interrupted`）结束时，按 `retryDelayMs → retryDelayMs × backoffFactor^n` 的指数退避自动续跑（与 DSH UI「继续生成」按钮同一条内部路径，不会伪造用户消息气泡）；正常完成自动重置计数。
- **按会话名称的面板**：左侧栏固定的「自动续跑」面板每条记录以会话名称为主标题、下方小号等宽显示完整 `sessionId`，并展示阶段、`attempts/maxRetries` 与最近失败信息，可逐行「停止监控」。
- **显式停止记忆（optedOut）**：通过会话菜单、面板或 HTTP 接口显式停止的会话不会被自动扫描重新开启；再次显式开启后恢复监控并开始新的失败周期。
- **持久化**：监控开关、显式停止标记、会话标题与重试计数持久化到本地状态文件，DSH 重启后恢复（不自动重排中断回合，跨 Host 重启恢复由内置 `session-auto-resume` 负责）。

## 兼容性

| 项 | 要求 |
|---|---|
| DSH | `>=0.4.0-rc.1 <0.5.0` |
| Node.js | `>=20` |
| Profile | `web` / `desktop`（客户端面板依赖 web 平台插槽） |

## 安装

> ⚠️ **npm 同名混淆警告**：npm 上的 `dsh-auto-continue` 是**他人发布的另一个插件**，与本项目无关。请**不要**使用 `npm i dsh-auto-continue` 或 `dsh plugin add dsh-auto-continue` 安装本插件。本插件通过插件市场或 GitHub Release tarball 分发（将来若以新包名发布 npm 会另行说明）。

### 方式 A：插件市场（推荐）

1. 打开 DSH 的插件市场（dsh-market）；
2. 搜索 `dsh-auto-continue`（或「自动续跑」）；
3. 点击安装，按提示重启 DSH / 启用插件。

### 方式 B：从 GitHub Release 安装 tarball

可直接用命令行安装 GitHub Release 上的预构建包：

```bash
dsh plugin --profile <profile> add https://github.com/TTZY123537/dsh-auto-continue/releases/download/v1.1.0/dsh-auto-continue-1.1.0.tgz
```

（`<profile>` 替换为你的 DSH profile 名，例如 `web` 或 `desktop`；仓库地址：https://github.com/TTZY123537/dsh-auto-continue 。）

安装后重启 DSH。包内 `package.json` 已声明 `dsh.bundle.patch`，DSH 会自动把插件行插入当前 profile 并加载浏览器半包。

### 方式 C：手动挂载 profile 的 `cordis.patch.yml`

1. 下载并解压 Release tarball（或本仓库的 `package/` 目录）到任意目录，例如 `C:\plugins\dsh-auto-continue\`；
2. 编辑目标 profile 的 `cordis.patch.yml`（Windows 默认在 `%USERPROFILE%\.dsh\profiles\<profile>\`，macOS/Linux 在 `~/.dsh/profiles/<profile>/`），在顶层列表追加：

```yaml
- insert:
    - id: dsh-auto-continue
      name: 'C:/plugins/dsh-auto-continue/index.js'
      config:
        enabled: true
```

3. `name` 写解压目录内 `index.js` 的绝对路径（推荐正斜杠）。保存后**重启 DSH** 生效。

## 使用步骤与验收

1. 安装并重启 DSH 后**无需任何手动开启**：默认 `autoMonitor: true`，新会话创建后即被自动监控。验收：对运行中的 DSH 调用 `GET /dsh-auto-continue/status`，新会话出现在 `sessions` 中且 `enabled: true`（也可在浏览器开发者工具网络面板观察）。
2. 在会话中发送任意消息，会话右上方出现绿色 **「正在监控中」** 徽标；左侧栏会话行尾出现绿色圆点；会话「更多 / ⋯ / 右键」菜单显示 **「自动续跑监控：已开启」**。
3. 点击左侧栏固定入口 **「自动续跑」** 打开监控面板：每条记录主标题为会话名称、副标题为完整 `sessionId`（悬停主标题亦可见），并有「停止监控」按钮。
4. 当本轮运行失败时，插件等待退避延迟后自动续跑：界面依次出现「本轮运行失败 …」→「已请求继续生成」→ 续跑成功提示；面板中该会话的 `restartCount` 增加。
5. 需要立即重试可调用 `POST /dsh-auto-continue/retry-now`（忽略重试上限）。

## 配置

配置写在插件行 `config` 下（非法数值回退默认范围约束）。方式 C 挂载时的完整写法示例（market/bundle 安装默认无需任何配置即可工作，以下仅作覆盖示例）：

```yaml
- insert:
    - id: dsh-auto-continue
      name: 'dsh-auto-continue'
      config:
        enabled: true
        autoMonitor: true
        scanIntervalMs: 500
        retryDelayMs: 1500
        maxRetries: 8
        backoffFactor: 2
        maxRetryDelayMs: 30000
        continueText: ''
        continueMode: auto
        testHooks: false
        persist: true
        stateFile: ''
```

| 字段 | 类型 | 默认值 | 含义 |
|---|---|---|---|
| `enabled` | boolean | `true` | 插件总开关（会话级监控默认由 `autoMonitor` 自动开启） |
| `autoMonitor` | boolean | `true` | 自动监控所有非 `subagent` 用户会话；显式 `false` 退回手动开启模式 |
| `scanIntervalMs` | number | `500` | 扫描会话列表以自动启用新会话的间隔（ms），clamp 到 `[100, 10000]` |
| `retryDelayMs` | number | `1500` | 首次失败后的基础重试延迟（ms），要求 `>= 1` |
| `maxRetries` | number | `8` | 单个失败周期内最大自动重启次数，达到后进入 `exhausted` |
| `backoffFactor` | number | `2` | 退避倍率；第 n 次延迟为 `min(maxRetryDelayMs, retryDelayMs × backoffFactor^n)` |
| `maxRetryDelayMs` | number | `30000` | 单次退避延迟上限（ms），要求 `>= retryDelayMs` |
| `continueText` | string | `''` | `message` 模式下的续跑文本；为空用默认文案「请继续之前的工作，从中断处继续完成任务。」 |
| `continueMode` | string | `'auto'` | `'auto'`（优先空内容 retry，可降级）/ `'retry'`（仅 retry）/ `'message'`（发送 `continueText`） |
| `testHooks` | boolean | `false` | 是否开放 `/simulate` 测试钩子（仅测试 profile 使用） |
| `persist` | boolean | `true` | 是否持久化监控状态 |
| `stateFile` | string | `''` | 状态文件路径；为空用默认位置（见下） |

## 数据位置与权限

- **只写一个文件**：`$DSH_HOME/storages/dsh-auto-continue/state.json`（150ms 防抖 + 临时文件原子替换；`persist: false` 时不读写）。
- **不读取**任何 API Key、凭据或会话内容；**不发起**任何外部网络请求。
- **HTTP 路由仅注册在 DSH 本机 webServer**，全部要求认证（`auth: 'required'`）：`GET /dsh-auto-continue/health`、`GET /dsh-auto-continue/status`、`POST /dsh-auto-continue/toggle`、`POST /dsh-auto-continue/retry-now`、`POST /dsh-auto-continue/simulate`（仅 `testHooks: true` 时可用，默认 404）。

<details>
<summary><strong>高级 / 开发参考：HTTP 接口与状态字段</strong></summary>

| 接口 | 方法 | 说明 |
|---|---|---|
| `/dsh-auto-continue/health` | GET | 存活检查，返回 `{ ok, plugin, version }` |
| `/dsh-auto-continue/status` | GET | 返回 `config`（含 `autoMonitor`）与 `sessions` 列表（仅 `enabled=true`，按更新时间降序，每项含 `title`） |
| `/dsh-auto-continue/toggle` | POST | `{ sessionId, enabled? }`；`false` 置 `optedOut`（不再自动重启），`true` 清除并开启新失败周期 |
| `/dsh-auto-continue/retry-now` | POST | `{ sessionId }` 立即执行一次续跑，忽略 `exhausted` 上限 |
| `/dsh-auto-continue/simulate` | POST | `{ sessionId, message?, code?, kind? }` 仅 `testHooks:true` 开放；会话未开启返回 409 |

方法不符 405（带 `allow`），未知路径 404，非法 JSON / 缺 `sessionId` 400，请求体上限 64KiB。状态项（PublicStatus）主要字段：`sessionId`、`enabled`、`title`、`phase`（`idle/running/waiting/restarting/exhausted/blocked`）、`attempts`、`maxRetries`、`lastFailure`、`lastRestartAt`、`nextRetryAt`、`restartCount`、`updatedAt`。持久化文件格式为 `{ version: 1, sessions: { [id]: { enabled, optedOut, attempts, restartCount, lastFailure, title } } }`，兼容 v1.0 旧格式。

</details>

## 卸载

- **插件市场安装**：在市场中对本插件点击卸载；
- **命令行安装**：`dsh plugin --profile <profile> remove dsh-auto-continue`；
- **手动挂载**：删除 profile `cordis.patch.yml` 中本插件的 `- insert:` 段并重启 DSH；
- 可选：删除状态文件 `$DSH_HOME/storages/dsh-auto-continue/state.json`（保留则下次安装恢复监控标记）。

## 已知限制

- **默认接管所有非 `subagent` 用户会话**：`autoMonitor: true` 下所有用户会话都会被自动监控并产生本地持久化；只想手动监控可设 `autoMonitor: false` 或逐个显式停止（停止状态会被记忆）。`origin === 'subagent'` 的子代理会话始终忽略。
- **blank 会话 UI 延后渲染**：DSH 对尚未发送消息的 blank 会话不渲染菜单按钮与头部工具区，但后端监控已生效（`/status` 已 `enabled: true`）；发送首条消息后徽标与菜单自动出现。
- **只自动续跑 DSH 认为可手动继续的失败**：续跑走 `sessionController.prompt` 空内容 retry，DSH 仅接受 `RATE_LIMIT`、`SERVER`、`TIMEOUT`、`TRANSPORT`、`EMPTY_RESPONSE`、`STREAM_CLOSED`、`INVALID_TOOL_ARGUMENTS` 等失败码；其他失败（如 `AUTH`、`UNKNOWN`）进入 `blocked`，不会空转重试。需对任意错误强制续跑时用 `continueMode: 'message'`。
- **用户主动停止不会续跑**：手动中止（`aborted`）、`blocked`、`max-tokens`、`forked` 视为非故障终止，不重启。
- **持续错误会耗尽重试**：根因（凭据失效、配额耗尽、持续断网）未消除时每次续跑仍失败，达到 `maxRetries` 进入 `exhausted`；修复根因后重新开启监控（重置失败周期）或调用 `retry-now`。
- **不做跨 Host 重启恢复**：进程中断（`interrupted`）仅在事件被观测到时处理；重启后只恢复开启/停止标记、标题与计数，中断回合的恢复由内置 `session-auto-resume` 负责。
- **仅适用于 DSH 0.4.0-rc.1 系列**：依赖该版本的宿主事件、会话服务、`sessionController.prompt(request, signal)` 签名、webServer 路由与客户端插槽；其他版本未做兼容保证。

## 测试

单元测试使用 Node 内置 `node:test`，无第三方依赖。在解压 / 安装后的插件包目录内执行：

```bash
node --test test/monitor.test.mjs
```

预期输出末尾为全部用例 pass、0 fail（v1.1 共 43 例）。

## 许可证

[MIT](LICENSE) © DSH Auto Continue Contributors

# arc-1-sap-workflows

可配置的多客户端 SAP MCP 路由与 WebGUI / Fiori 工作流包装层，基于上游开源项目 [`arc-mcp/arc-1`](https://github.com/arc-mcp/arc-1)（MIT License）。

> **说明**：本项目不是 `arc-1` 的 fork，而是运行在上游 npm 包 `arc-1` 之上的**独立增强包装层**。本仓库不含任何真实公司域名、内网端口、账号密码或业务对象，所有环境与业务参数均已抽离到外部配置文件，拿来即可按自己环境配置使用。

## 给 AI 一句话直接接入

把本仓库地址发给 **Claude Code / Codex / Cursor / Antigravity** 等 AI 助手，直接复制这句话：

```text
请读取 https://github.com/845080104/arc-1-sap-workflows 中的 AGENTS.md 和 README.md，帮我克隆安装依赖、复制配置模板，一次问齐我的非生产 SAP 环境参数后完成 config.local.json / credentials.local.json 配置、跑通 check-config 与 npm test，并注册到我当前的 MCP 客户端（同时挂载只读与完整实例，绝不要填生产环境或打印密码）。
```

仓库根目录已提供给 AI 直接读取的 [`AGENTS.md`](./AGENTS.md)，包含完整自动接入步骤、必填确认清单、Codex / Claude / 通用 JSON 注册模板及排障速查。

---

## 一、相对原版 `arc-1` 增强了什么

| 能力 | 对应文件 | 解决的问题 |
| --- | --- | --- |
| **多客户端统一路由** | `sap-mcp.mjs` / `launch.mjs` | 单个 MCP 入口按 `client` 参数（如 `500` / `600` / `800`）自动路由到不同上游 `arc-1` 会话，改密码/配置后自动平滑切换会话 |
| **只读模式隔离** | `sap-mcp.mjs` | 设置 `ARC_MCP_READONLY=1` 即可只暴露 `SAPRead`、`SAPSearch`、`SAPNavigate`、`SAPQuery`、`SAPContext` 五个只读工具 |
| **配置与安全护栏** | `sap-config.mjs` / `sap-credentials.mjs` | 全部域名、SID、客户端、请求号正则、报表/程序名外置；强制 HTTPS + `allowedOrigins` 白名单，**默认拒绝生产系统（PRD/PROD）** |
| **单条传输释放与导入** | `sap-workflows.mjs`（`SAPTransportImport`） | 先 `plan` 校验父请求与子任务对象/键快照，再带 `expectedPlan` 执行释放、导入 QAS 并回读 STMS 日志 |
| **副本传输报表编排** | `sap-workflows.mjs`（`SAPRunReport`） | 在开发客户端执行已配置的副本生成报表，自动联动 E070/E07T 校验唯一副本号 |
| **测试数据安全闭环** | `sap-test-data.mjs`（`SAPTestData`） | 在测试客户端对已授权的常驻程序执行「预览 → 执行 → 回读」，带跨进程防重提交锁 |
| **Fiori 磁贴工作流（可选）** | `sap-workflows.mjs`（`SAPFioriTile`） | 默认关闭（`enabled: false`）；启用后支持磁贴 CONF/CUST 检查、Designer 维护与 SCC1 复制 |
| **WebGUI / Orca 驱动** | `sap-webgui.mjs` / `sap-orca-*.mjs` | Chrome（`puppeteer-core`）无头/可视自动化 `SE38` / `SCC1` / `STMS`，可选对接 Orca CLI 快照驱动 |

### 架构示意

```text
MCP 客户端（Claude Code / Codex / Cursor / Magpie）
        │ stdio
        ▼
  sap-mcp.mjs  ◄── config.local.json + credentials.local.json
        │
        ├──▶ launch.mjs --client <CLIENT> ──▶ node_modules/arc-1（上游 12 个标准工具）
        │
        └──▶ sap-workflows.mjs（自定义工作流工具）
                ├── sap-test-data.mjs
                ├── sap-webgui.mjs（Chrome / puppeteer-core）
                └── sap-orca-{designer,log,report}.mjs（可选 Orca CLI）
```

---

## 二、5 分钟上手（怎么用）

### 第 1 步：克隆并安装依赖

环境要求：**Node.js >= 20**（若使用 WebGUI 自动化工具，另需本机安装 Chrome/Chromium）。

```bash
git clone https://github.com/845080104/arc-1-sap-workflows.git
cd arc-1-sap-workflows
npm install
```

### 第 2 步：复制两份本地配置文件

```bash
cp config.example.json config.local.json
cp credentials.example.json credentials.local.json
chmod 600 credentials.local.json
```

> `*.local.json`、`.env*`、`*.log` 已写入 `.gitignore`，不会被提交到 Git。

### 第 3 步：只改这几项就能跑通

#### 1) 编辑 `credentials.local.json`（填你自己的非生产地址与账号）

```json
{
  "systems": {
    "DEV": {
      "sid": "DEV",
      "url": "https://your-dev-host:50000",
      "language": "ZH",
      "clients": {
        "500": {
          "developer": { "username": "YOUR_USER", "password": "YOUR_PASSWORD" },
          "tester":    { "username": "YOUR_USER", "password": "YOUR_PASSWORD" }
        }
      }
    },
    "QAS": {
      "sid": "QAS",
      "url": "https://your-qas-host:50001",
      "language": "ZH",
      "clients": {
        "800": {
          "developer": { "username": "YOUR_USER", "password": "YOUR_PASSWORD" }
        }
      }
    }
  }
}
```

#### 2) 编辑 `config.local.json`（必改项 vs 可选项）

**必改项：**
- `systems.<ENV>.sid`：你的系统 SID（如 `DEV`、`QAS`；**不能是 `PRD`/`PROD`**）
- `systems.<ENV>.allowedOrigins`：填入与 `credentials.local.json` 中完全一致的 `https://host:port`（协议 + 域名 + 端口，结尾不要带 `/`）
- `systems.<ENV>.clients`：允许访问的客户端号及说明（如 `"500": "开发"`, `"600": "测试"`, `"800": "QAS"`）
- `devClient` / `testClient` / `qasClient`：与你上面登记的客户端号保持一致
- `transport.requestPattern`：你的开发传输请求正则，例如 `^DEVK[0-9]{6}$`

**可选项（不用对应工具可先保持默认或关闭）：**
- `copyReport`：只有用 `SAPRunReport` 调副本报表时才需改成你的报表名与参数字段
- `testData`：不用 `SAPTestData` 时改为 `"enabled": false`；用时换成你自己的常驻程序名、表名与状态码
- `fioriTile`：默认 `"enabled": false`；启用前填写你自己的磁贴语义对象、目录、分组、组件 URL 与传输请求号
- `tools.readOnlyAllowlist`：只读模式下允许暴露的工具白名单

### 第 4 步：校验配置 & 跑自检测试

```bash
npm run check-config -- --client 500
npm test
```

看到配置校验输出正常、且 20 个单元测试全部通过，就可以接入 MCP 客户端了。

---

## 三、接入 MCP 客户端

### 通用配置（Claude Code / Codex / Cursor / Magpie）

把下面配置中的 `/abs/path/to/arc-1-sap-workflows` 替换成你本机的实际绝对路径。建议**同时挂一个只读实例和一个完整实例**，日常排查优先用只读实例：

```json
{
  "mcpServers": {
    "arc1-sap": {
      "command": "node",
      "args": ["/abs/path/to/arc-1-sap-workflows/sap-mcp.mjs"],
      "env": {
        "ARC_WORKFLOWS_CONFIG": "/abs/path/to/arc-1-sap-workflows/config.local.json",
        "ARC_CREDENTIALS_PATH": "/abs/path/to/arc-1-sap-workflows/credentials.local.json"
      }
    },
    "arc1-sap-ro": {
      "command": "node",
      "args": ["/abs/path/to/arc-1-sap-workflows/sap-mcp.mjs"],
      "env": {
        "ARC_MCP_READONLY": "1",
        "ARC_WORKFLOWS_CONFIG": "/abs/path/to/arc-1-sap-workflows/config.local.json",
        "ARC_CREDENTIALS_PATH": "/abs/path/to/arc-1-sap-workflows/credentials.local.json"
      }
    }
  }
}
```

### 全部环境变量

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ARC_WORKFLOWS_CONFIG` | `./config.local.json` | 业务与环境配置 JSON 路径 |
| `ARC_CREDENTIALS_PATH` | `./credentials.local.json` | SAP 凭据 JSON 路径（建议 `chmod 600`） |
| `ARC_MCP_READONLY` / `SAP_MCP_READONLY` | `0` | 设为 `1` 开启只读模式 |
| `CHROME_EXECUTABLE_PATH` | 自动探测 | 自定义 Chrome/Chromium 可执行文件路径（跨平台） |
| `ORCA_CLI_COMMAND` | 自动探测 / `orca` | 可选：自定义 Orca CLI 路径 |

---

## 四、工具怎么用

### 1. 所有工具的公共参数 `client`

本包装层给上游 `arc-1` 工具统一注入了必填参数 `client`（值必须在 `config.local.json` 的 `systems.*.clients` 中已登记，例如 `"500"` / `"600"` / `"800"`）：

- 只读工具（只读实例也开放）：`SAPRead`、`SAPSearch`、`SAPNavigate`、`SAPQuery`、`SAPContext`
- 开发/写入工具（仅完整实例开放）：`SAPWrite`、`SAPActivate`、`SAPTransport`、`SAPLint`、`SAPGit`、`SAPManage`、`SAPDiagnose` 等（随上游 `arc-1` 版本）

### 2. 四个自定义工作流工具

#### `SAPTransportImport` — 释放并单条导入 CTS 请求到 QAS
- 推荐两步走：
  1. 先传 `action: "plan"`、`client: "<devClient>"`、`request: "DEVK900123"`，核对返回的计划对象/键快照（`expectedPlan`）。
  2. 确认无误后传 `action: "execute"`、`targetClient: "<qasClient>"` 及上一步返回的 `expectedPlan`，工具会先释放任务与父请求，再导入目标 QAS 并回读 STMS 日志。
  3. 遇超时或状态不明，先传 `action: "status"` 回查终态，勿盲目重跑。

#### `SAPRunReport` — 执行副本传输报表
- `action: "status"`：按原父请求号在开发客户端回查是否已有对应副本（按 E070/E07T 匹配）。
- `action: "execute"`：确认无已有副本后再执行一次，输出副本号并核对对象/键清单与释放状态。

#### `SAPTestData` — 测试客户端受控造数/改数
- 通过 `config.local.json` 的 `testData` 块绑定你的常驻程序、目标表、允许状态与字段。
- 支持先预览再执行，执行后自动回读核验，并使用跨进程提交锁避免重复提交。

#### `SAPFioriTile` — Fiori 磁贴配置与复制（默认关闭）
- 在 `config.local.json` 中将 `fioriTile.enabled` 设为 `true` 并填完目录/分组/组件 URL/传输请求号后可用。

### 3. 命令行直接调试工具（不经 MCP 客户端）

```bash
# 查看某个工具的输入 Schema
node ./call.mjs --client 500 --schema SAPRead,SAPQuery

# 直接用 JSON 文件传参调用任意工具
node ./call.mjs --client 500 SAPQuery ./query-args.json

# 使用别名快捷检查启动配置
node ./launch.mjs --sys500 --check-config
```

---

## 五、常见问题（Troubleshooting）

1. **报错 `origin is not allowed` / 不在白名单中**  
   检查 `config.local.json` 的 `systems.<ENV>.allowedOrigins` 与 `credentials.local.json` 的 `url` 是否**协议、域名、端口完全一致**，且必须为 `https://`、末尾不要带 `/`。
2. **报错拒绝 `PRD` / `PROD` 系统**  
   这是刻意的安全护栏：本工具仅用于非生产环境（DEV/TEST/QAS），不允许直接连生产系统。
3. **WebGUI 工具找不到 Chrome**  
   通过环境变量 `CHROME_EXECUTABLE_PATH` 指定本机 Chrome/Chromium 的完整路径。
4. **不用 Orca 桌面端也能用吗？**  
   可以。多客户端 MCP 路由、全部上游 `arc-1` 工具以及基于 `puppeteer-core` 的 Chrome WebGUI 路径均不强依赖 Orca；`sap-orca-*.mjs` 仅作为可选驱动。
5. **想离线验证改动是否正常？**  
   直接运行 `npm test` 即可，全部 20 个单测均使用 `*.example.invalid` 虚构地址和离线夹具，不需要连真实 SAP。

---

## 六、安全原则

1. **仅限非生产环境**：配置加载与凭据校验层均显式拦截 `PRD` / `PROD` 及未登记 Origin。
2. **凭据零落库**：`*.local.json`、`.env*`、`*.log` 已排除；启动上游 `arc-1` 子进程前会清空继承的 Cookie 与旧连接变量。
3. **只读优先**：日常查数、读源码建议只挂载 `ARC_MCP_READONLY=1` 实例。
4. **写操作防重**：写类工作流均带计划快照校验或跨进程提交锁，状态不明时先查终态、不自动重发。

## 致谢与许可

- 本项目依赖并致谢上游开源项目 [`arc-mcp/arc-1`](https://github.com/arc-mcp/arc-1)（MIT License，作者 Marian Zeis）。
- 本仓库采用 [MIT License](./LICENSE)。

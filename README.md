# arc-1-sap-workflows

可配置的多客户端 SAP MCP 路由与 WebGUI / Fiori 工作流包装层，基于上游开源项目 [`arc-mcp/arc-1`](https://github.com/arc-mcp/arc-1)（MIT License）。

> 本仓库仅包含通用架构与占位示例配置，不含任何真实公司域名、内网端口、账号密码或业务对象。使用前请复制示例配置到本地并填入你自己的非生产环境信息。

## 功能清单

- **多客户端 MCP 路由（`sap-mcp.mjs`）**：按 `client` 参数将请求动态路由到对应的上游 `arc-1` 会话，支持凭据变更后平滑退休旧会话、目录聚合与只读模式隔离。
- **外部化配置与安全护栏（`sap-config.mjs` / `sap-credentials.mjs`）**：
  - 全部系统 SID、客户端、允许的 HTTPS Origin 白名单、传输请求正则、自定义报表/程序/业务对象均由外部 JSON 配置驱动。
  - 默认拒绝生产系统（`PRD` / `PROD`）及未登记的 `allowedOrigins`。
- **自定义工作流工具（`sap-workflows.mjs`）**：
  - `SAPTransportImport`：核对 CTS 父请求与子任务对象/键快照（`expectedPlan`），先释放再导入到目标 QAS 客户端并读取 STMS 日志。
  - `SAPRunReport`：在开发客户端调用已注册的副本传输报表（如 `Z_COPY_REPORT`），按 E070/E07T 联动校验唯一副本请求。
  - `SAPTestData`：在测试客户端对已授权的测试数据常驻程序（如 `Z_TEST_DATA`）执行预览/执行/回读闭环与防重提交锁。
  - `SAPFioriTile`（默认 `enabled: false`）：可选的 Fiori 磁贴 CONF/CUST 检查、Designer 维护与 SCC1 复制工作流。
- **跨平台自动化驱动**：
  - `sap-webgui.mjs`：基于 `puppeteer-core` 的 Chrome WebGUI 自动化（`SE38` / `SCC1` / `STMS`）。
  - `sap-orca-*.mjs`：可选的 Orca CLI 无障碍快照驱动与故障回退。

## 架构说明

```text
MCP Client (Claude / Codex / Magpie)
        │ stdio
        ▼
  sap-mcp.mjs  ──(config.local.json + credentials.local.json)──┐
        │                                                       │
        ├──▶ launch.mjs --client <C> ──▶ node_modules/arc-1     │
        │                                                       │
        └──▶ sap-workflows.mjs                                  │
                ├── sap-test-data.mjs                           │
                ├── sap-webgui.mjs (Chrome / puppeteer-core)    │
                └── sap-orca-{designer,log,report}.mjs (Orca)   │
```

## 快速开始

### 1. 安装依赖

要求 Node.js >= 20：

```bash
npm install
```

### 2. 创建本地配置（已加入 `.gitignore`，不会提交）

```bash
cp config.example.json config.local.json
cp credentials.example.json credentials.local.json
```

也可通过环境变量指定配置文件路径：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ARC_WORKFLOWS_CONFIG` | `./config.local.json` | 业务与环境配置文件路径 |
| `ARC_CREDENTIALS_PATH` | `./credentials.local.json` | 凭据文件路径（建议 `chmod 600`） |
| `ARC_MCP_READONLY` / `SAP_MCP_READONLY` | `0` | 设为 `1` 启用只读模式，仅暴露白名单只读工具 |
| `CHROME_EXECUTABLE_PATH` | 自动探测 | 自定义 Chrome 可执行文件路径 |
| `ORCA_CLI_COMMAND` | 自动探测 / `orca` | 自定义 Orca CLI 路径 |

### 3. 核心配置项说明（`config.example.json`）

- `systems`（系统定义）：`DEV` / `QAS` 的 `sid`、`allowedOrigins`（HTTPS 白名单，仅非生产）与 `clients` 标签映射。
- `clientAliases`（启动别名）：供 `launch.mjs` 使用的快捷参数（如 `--sys500`）。
- `transport.requestPattern`（传输请求正则）：如 `^DEVK[0-9]{6}$`，替代任何硬编码前缀。
- `copyReport`（副本报表）：`program`、`screen`、`requestField`、`requestFieldLabels`、`excludedRequests`。
- `testData`（测试数据程序）：`enabled`、`client`、`program`、`screen`、`operation`、`receiptPrefix`、`table`、`draftTable`、`formCode`、`allowedStatus`、`targetField`、`keyField`、`docNumberField`。
- `fioriTile`（Fiori 磁贴工作流）：默认关闭（`enabled: false`）；启用前须填写你自己的目录、分组、组件、URL 与原请求号。
- `tools.readOnlyAllowlist`（只读白名单）：只读模式下允许暴露的上游工具列表。

### 4. 校验配置与运行测试

```bash
npm run check-config -- --client 500
npm test
```

## MCP 注册示例

### Claude / Codex / 通用 `mcpServers`

```json
{
  "mcpServers": {
    "arc1-sap-workflows": {
      "command": "node",
      "args": ["/path/to/arc-1-sap-workflows/sap-mcp.mjs"],
      "env": {
        "ARC_WORKFLOWS_CONFIG": "/path/to/config.local.json",
        "ARC_CREDENTIALS_PATH": "/path/to/credentials.local.json"
      }
    },
    "arc1-sap-workflows-ro": {
      "command": "node",
      "args": ["/path/to/arc-1-sap-workflows/sap-mcp.mjs"],
      "env": {
        "ARC_MCP_READONLY": "1",
        "ARC_WORKFLOWS_CONFIG": "/path/to/config.local.json",
        "ARC_CREDENTIALS_PATH": "/path/to/credentials.local.json"
      }
    }
  }
}
```

### CLI 直接调用或查看 Schema

```bash
node ./call.mjs --client 500 --schema SAPRead,SAPQuery
node ./call.mjs --client 500 SAPQuery ./query-args.json
```

## 安全原则

1. **仅限非生产环境**：配置加载与凭据校验层均显式拦截 `PRD` / `PROD` 系统及不在 `allowedOrigins` 白名单中的地址。
2. **凭据零落库**：`*.local.json`、`.env*`、`*.log` 已在 `.gitignore` 中排除；启动上游 `arc-1` 前会清空继承的 Cookie 与旧连接变量。
3. **只读优先**：日常排查建议挂载 `ARC_MCP_READONLY=1` 实例，仅开放 `SAPRead`、`SAPSearch`、`SAPNavigate`、`SAPQuery`、`SAPContext`。
4. **写操作防重**：`SAPTransportImport`、`SAPRunReport`、`SAPTestData`、`SAPFioriTile` 均要求计划快照或跨进程提交锁，不确定状态不自动重发。

## 致谢与许可

- 本项目依赖并致谢上游开源项目 [`arc-mcp/arc-1`](https://github.com/arc-mcp/arc-1)（MIT License，作者 Marian Zeis）。
- 本仓库采用 [MIT License](./LICENSE)。

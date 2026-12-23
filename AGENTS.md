# AGENTS.md — AI 自动接入指引

当你（AI 助手 / Coding Agent）被要求接入 **`arc-1-sap-workflows`** 时，请严格按以下顺序执行。

## 安全底线（必须遵守）
1. **仅限非生产环境**：绝不将 `PRD` / `PROD` 生产系统填入 `config.local.json` 或 `credentials.local.json`。
2. **绝不提交或回显凭据**：`config.local.json` 与 `credentials.local.json` 严禁 `git add`、严禁打印明文密码/令牌/Cookie。
3. **默认先接只读实例**：排查、读码、查数优先注册 `ARC_MCP_READONLY=1` 的只读实例；写入/激活/传输实例按用户明确需要再挂。
4. **不要猜参数**：向用户索要其真实环境信息（不要用占位符直接启动真连接）。

## 标准接入步骤

### 1. 环境检查与安装
```bash
node -v   # 要求 >= 20
git clone https://github.com/845080104/arc-1-sap-workflows.git
cd arc-1-sap-workflows
npm install
```

### 2. 复制配置模板
```bash
cp config.example.json config.local.json
cp credentials.example.json credentials.local.json
chmod 600 credentials.local.json
```

### 3. 向用户确认以下最少必填信息（一次问齐）
- **DEV（开发/测试）系统**：`sid`、`https://host:port`（结尾无 `/`）、客户端号（如 `500` / `600`）、各客户端账号密码（可让用户自己写入 `credentials.local.json`，或按用户提供方式写入）
- **QAS（质量测试）系统（可选）**：`sid`、`https://host:port`、客户端号（如 `800`）与账号密码
- **传输请求正则**：例如 `^DEVK[0-9]{6}$`
- **可选工具**：是否需要使用 `SAPRunReport`（需提供副本报表名）、`SAPTestData`（不需要则设 `testData.enabled = false`）、`SAPFioriTile`（默认 `false`）

### 4. 写入两份本地配置
- `credentials.local.json`：写入 `systems.<ENV>.sid`、`url`、`language`、`clients.<CLIENT>.developer`（和可选 `tester`）。
- `config.local.json`：
  - `systems.<ENV>.allowedOrigins` 必须与 `credentials.local.json` 中 `url` 的 **protocol + host + port 完全一致**（无尾部 `/`）。
  - 更新 `systems.<ENV>.clients`、`devClient` / `testClient` / `qasClient`、`transport.requestPattern`。
  - 不用的可选工具保持 `enabled: false` 或留占位。

### 5. 本地校验（必须通过再注册 MCP）
```bash
npm run check-config -- --client <devClient>
npm test
```
- `check-config` 会验证非生产白名单与配置格式；
- `npm test` 跑 20 个离线单测，必须全部通过。

### 6. 注册到用户的 MCP 客户端
把 `<ABS_PATH>` 替换为仓库在本机的绝对路径：

- **Claude Code / Cursor / 通用 `mcpServers` JSON**：
```json
{
  "mcpServers": {
    "arc1-sap": {
      "command": "node",
      "args": ["<ABS_PATH>/sap-mcp.mjs"],
      "env": {
        "ARC_WORKFLOWS_CONFIG": "<ABS_PATH>/config.local.json",
        "ARC_CREDENTIALS_PATH": "<ABS_PATH>/credentials.local.json"
      }
    },
    "arc1-sap-ro": {
      "command": "node",
      "args": ["<ABS_PATH>/sap-mcp.mjs"],
      "env": {
        "ARC_MCP_READONLY": "1",
        "ARC_WORKFLOWS_CONFIG": "<ABS_PATH>/config.local.json",
        "ARC_CREDENTIALS_PATH": "<ABS_PATH>/credentials.local.json"
      }
    }
  }
}
```
- **Codex (`~/.codex/config.toml`)**：
```toml
[mcp_servers.arc1_sap]
command = "node"
args = ["<ABS_PATH>/sap-mcp.mjs"]

[mcp_servers.arc1_sap.env]
ARC_WORKFLOWS_CONFIG = "<ABS_PATH>/config.local.json"
ARC_CREDENTIALS_PATH = "<ABS_PATH>/credentials.local.json"

[mcp_servers.arc1_sap_ro]
command = "node"
args = ["<ABS_PATH>/sap-mcp.mjs"]

[mcp_servers.arc1_sap_ro.env]
ARC_MCP_READONLY = "1"
ARC_WORKFLOWS_CONFIG = "<ABS_PATH>/config.local.json"
ARC_CREDENTIALS_PATH = "<ABS_PATH>/credentials.local.json"
```

### 7. 首次验证
提示用户重启/重载 MCP 客户端后，用 `arc1-sap-ro` 调一次只读 `SAPSearch`（传 `client: "<devClient>"`, `query: "Z*"`, `maxResults: 5`）确认连通。不要在首次验证时调用任何写操作或导入操作。

## 排障速查
- **`origin is not allowed`**：检查 `allowedOrigins` 与 `credentials.local.json` 的 `url` 是否一字不差（必须是 `https://host:port`，无尾部 `/`）。
- **拒绝 `PRD`/`PROD`**：安全护栏，禁止接入生产系统。
- **找不到 Chrome**：设置环境变量 `CHROME_EXECUTABLE_PATH` 指向本机 Chrome/Chromium 可执行文件。
- **不需要 Orca**：`sap-orca-*.mjs` 仅可选，不影响 MCP 路由和 `puppeteer-core` WebGUI 路径。

# Memory Network · Agent 记忆网络

面向 MemoraX 黑客松 T5 × T7 的独立全栈原型。产品场景是跨 Agent 协作任务：调研、策略和交付 Agent 共享有边界的记忆网络；交接引用来源；用户可查看、修正和撤回记忆，并观察下游影响。

## 本机运行

要求 Node.js 22+。当前版本使用 Node 内置 `node:sqlite`，不需要安装 npm 依赖。

```bash
node server.js
```

浏览器打开 `http://127.0.0.1:4173`。数据持久化在 `data/memory-network.sqlite`。首次启动会写入用于演示的预置历史，并在界面和审计记录中标明。请不要把该数据库作为真实用户数据样本。

从 GitHub 克隆后运行：

```bash
git clone https://github.com/LW-star216/agent-memory-network.git
cd agent-memory-network
node server.js
```

仓库只包含源码和无密钥模板，不包含本机 SQLite 数据库、WAL/SHM 文件、`.env` 或个人记忆。

## 接入模型与 MemoraX

复制 `.env.example` 为 `.env`，只在 `.env` 或系统环境变量设置服务端密钥。`.env` 与 SQLite 数据文件已被 `.gitignore` 排除。

- `MODEL_BASE_URL`：OpenAI 兼容接口根地址，例如 `https://cn.affordablerouter.com/v1`
- `MODEL_API_KEY`：模型平台密钥
- `MODEL_NAME`：精确模型 ID
- `MEMORAX_BASE_URL`：MemoraX API 根地址，默认 `https://platform.memoraxai.com`
- `MEMORAX_API_KEY`：需具备 Add、Search 与任务状态读取权限
- `MEMORAX_USER_ID`：此应用独立使用的 MemoraX 用户命名空间，Add/Search 必须保持相同

未配置密钥时应用进入演示模式：本地 SQLite 的业务闭环仍可交互，模型回答由本地检索结果模板生成，MemoraX 读写不发起。配置模型密钥后回答会调用真实模型；配置 MemoraX 密钥后新增记忆走 Add → 异步状态轮询，提问会调用 Search。模型/MemoraX 服务异常会以 API 错误显示，不向用户伪报成功。

不要将真实密钥写入前端、仓库、截图或聊天记录。团队成员各自使用自己的密钥时，分别在个人机器设置环境变量；不要把队友的 API 密钥嵌入公共配置文件。

## 主要界面

- **记忆拓扑**：核心与专项记忆、Agent、引用/派生关系、交接与待治理事项。
- **记忆台账**：来源、Agent、版本、范围、状态、下游引用；编辑与撤回前可预览影响。
- **交接协议**：结构化交接摘要和可回溯引用。
- **冲突裁决**：展示双方主张和来源，支持采纳、并存或合并。
- **审计账本**：追加记录记忆和治理操作。
- **提问**：检索有效本地记忆，并在配置时联合 MemoraX Search，再由模型生成有来源的回答。

## API 路由

- `GET /api/health`, `/api/overview`, `/api/memories`, `/api/handoffs`, `/api/conflicts`, `/api/audit`, `/api/settings`
- `POST /api/memories`, `PATCH /api/memories/:id`, `DELETE /api/memories/:id`
- `POST /api/memories/:id/restore`：恢复已撤回的本地记录，保留原 ID 和历史；不会自动恢复下游产物
- `POST /api/impact/preview`, `/api/handoffs`, `/api/conflicts/:id/resolve`, `/api/ask`

## 重要能力边界

当前公开 MemoraX API 文档提供 Add、异步任务状态和 Search；没有找到客户端主动删除端点。应用“撤回”会在本地持久层停用源记忆、使应用维护的依赖关系失效，并展示被影响的下游对象。它不代表 MemoraX 服务器已物理删除远端记录。修改记忆也会让本应用的依赖对象进入待更新状态；之后应重新生成并显式保存新的摘要/结论。

第一版是单机原型，尚无用户登录、多人实时同步或部署级访问控制；不要暴露到公网或存放真实敏感个人记忆。Node 内置 SQLite 当前标注为实验能力，比赛部署前应评估稳定版 Node 的 SQLite 变化或替换为团队选定的数据库。

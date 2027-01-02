# Agent 接入指南

工具可以把模型分析嵌入一个业务动作。Toolbox 在本机通过 DeepSeek Harness Python SDK 运行工具循环，只有声明了 SSH 的动作才会向模型提供 `ssh_exec`。服务器端只需要已有的 SSH 环境。对话中心始终没有 SSH 执行权限。完整样例见 [Agent 演示](../tools/agent_demo/)。

## 环境与运行

- Python 3.10 及以上。在项目根目录运行 `python -m pip install -e ".[dev,agent]"` 或 `uv sync --extra dev --extra agent`。Dockerfile 已安装 `.[agent]`。SDK 固定为 `deepseek-harness-sdk==0.3.0rc2`，升级前应重新验证插件、工具列表和会话恢复。
- 使用单个 Uvicorn worker。运行中的任务、审批和 SSE 事件保存在进程内。重启后未完成的任务标记为中断，不重放远程命令。反向代理需要支持 SSE，关闭事件流缓冲，并允许等待审批期间的长连接。
- 每位用户在「设置 → AI 与 Agent」创建一套或多套个人配置。填写公网 HTTPS 的 OpenAI 兼容服务根地址，如 `https://api.deepseek.com`，框架追加 `/chat/completions`。选用支持流式输出的模型，SSH 动作还需支持函数调用。每套配置的多个模型共用一个 API Key。新增和编辑使用弹窗，通过各模型旁的「默认」复选框选择唯一默认项，defaultIndex 从 0 开始且不改变列表顺序。保存后可点击模型卡片逐个测试，每次只向指定模型发出一次简短请求，不能替代 SSH 工具调用验证。
- 所有请求使用用户选择的配置，包括测试和摘要。没有平台共用密钥、管理员模型限制或 Token 预算。切换服务地址需要重新填写密钥。将历史发送到不同地址前会要求用户确认。
- SDK 在独立子进程中运行。SDK 内部的模型标识与占位 Key 只用于本机回环桥接。平台向实际服务发送用户配置的模型名和密钥。框架管理历史消息、摘要和权限，Harness 管理本轮工具调用和结果回传。禁用 SDK 自带的本地 Shell、文件工具和自动压缩。

## 1. 声明动作策略

在工具的 `manifest.json` 根节点添加以下字段。每个动作 ID 应在工具内唯一，每条命令只能声明一次。manifest 会提供给前端，避免在指令中写入密码和内部凭据。

```json
{
  "agentActions": [
    {
      "id": "diagnose",
      "ssh": true,
      "instructions": "根据实际输出给出建议。用户拒绝的命令不要重试。",
      "conversationModes": ["new", "continue", "copy"],
      "retention": ["temporary", "persistent"],
      "commands": [
        {"command": "df -h", "purpose": "查看各挂载点的磁盘用量", "approval": false},
        {"command": "du -sh /var/log", "purpose": "统计日志目录大小，可能增加磁盘读取负载", "approval": true}
      ],
      "unregisteredCommandApproval": true
    }
  ]
}
```

| 字段 | 行为 |
| --- | --- |
| `ssh` | 默认关闭。纯文本业务动作可省略 SSH 字段、命令和服务器选择 |
| `conversationModes` | 默认只允许 `new`。按需加入 `continue` 原地续聊或 `copy` 复制后继续。允许仅开放已有对话 |
| `retention` | 默认允许临时和长期。继续和复制继承已有保存类型 |
| `commands` | 按完整字符串精确匹配。匹配时由开发者指定用途和是否审批 |
| `unregisteredCommandApproval` | 默认 `true`，模型必须解释自拟命令用途。设为 `false` 时所有未匹配的完整 Shell 命令都可直接执行 |

例如 `df -h | head` 不等于 `df -h`。管道、重定向、换行、参数及空格变化均按最终命令全文匹配。将未知命令设为自动执行，也会放行对已声明命令的改写。请结合目标 SSH 账号权限决定策略。

## 2. 在工具后端绑定动作

工具应在自己的路由内完成业务鉴权、绑定工具和动作 ID。工具可使用 `body.model_copy(update=...)` 填入已授权的业务上下文。前端无权声明执行策略或替换动作。以下示例与 [演示路由](../tools/agent_demo/backend/router.py) 一致。

```python
from fastapi import APIRouter, Request
from backend.app.core.config import get_settings
from backend.app.core.security import require_user
from backend.app.services import agent_service

router = APIRouter()

@router.post("/runs")
def diagnose(request: Request, body: agent_service.Turn):
    return agent_service.start(
        require_user(request),
        body,
        token=request.cookies.get(get_settings().session_cookie_name),
        tool_id="agent_demo",
        action_id="diagnose",
    )
```

请求使用 `profileId`、`model`、`text`、`mode`。选填的 `model` 必须属于该配置，省略时使用默认模型。对话界面会记住上次使用的模型，压缩按所选模型的窗口计算。新对话可以指定 `temporary`，继续和复制需要 `conversationId`。SSH 动作必须传用户有权访问的 `serverId`。返回 `conversationId` 和 `runId`。同一对话只允许一个活动任务。框架每轮根据调用方绑定权限，执行前重新检查登录、模型配置、工具和服务器。继续同一对话不会继承旧工具的 SSH 授权。

## 3. 获取普通文本或结构化结果

工具调用只需 `start()` 发起生成，完成后以同一个 `runId` 调用 `get_result()`。最终结果类型和展示方式由工具后端指定。两种方式都能独立启用已有的 SSH 能力，沿用同一套命令审批。模型在中途可以多次调用 SSH，格式限制只作用于最终回答。

| 调用方式 | `start()` 和 `get_result()` 参数 | 读取类型 | 默认对话展示 |
| --- | --- | --- | --- |
| 普通文本 | 省略 `output_schema` | `str` | 展示，支持流式预览 |
| 结构化生成 | 两次都传同一个 Pydantic 模型类 | 该类的实例 | 只显示结果已交给工具的提示 |

前一节的普通文本动作在运行完成后即可按 ID 读取。

```python
text = agent_service.get_result(
    require_user(request), run_id,
    tool_id="agent_demo", action_id="diagnose",
)
```

需要结构化结果时，工具开发者定义模型类。以下示例沿用上一节的路由和导入，完整实现见 [演示工具后端](../tools/agent_demo/backend/router.py)。

```python
from typing import Literal
from pydantic import BaseModel, Field

class Report(BaseModel):
    severity: Literal["normal", "attention", "unknown"]
    summary: str = Field(min_length=1, max_length=800)

@router.post("/reports")
def start_report(request: Request, body: agent_service.Turn):
    return agent_service.start(
        require_user(request), body,
        token=request.cookies.get(get_settings().session_cookie_name),
        tool_id="agent_demo", action_id="diagnose",
        output_schema=Report,
        show_output=False,
    )

@router.get("/reports/{run_id}")
def read_report(request: Request, run_id: str):
    report = agent_service.get_result(
        require_user(request), run_id,
        tool_id="agent_demo", action_id="diagnose",
        output_schema=Report,
    )
    # 工具决定哪些数据用于业务逻辑、哪些返回给界面。
    return {"needsAttention": report.severity == "attention"}
```

- `show_output` 只传给 `start()`。设为 `False` 时最终正文单独保存在该轮所属的对话数据库中。公共对话、调试页、SSE、SDK 会话文件以及后续上下文不会得到这段最终正文。原始问题、命令审批、命令输出和中间工具交互仍遵循原有可见性规则。过期或删除对话后无法再读取结果，副本不继承原任务的结果访问权。
- `show_output=True` 时，普通文本可以流式展示。结构化结果校验成功后才会显示 JSON。工具无需渲染聊天面板，也可以在自己的业务界面中直接使用返回对象。
- 后端将 Pydantic 模型的 JSON Schema 提供给模型，并在本地严格校验最终 JSON。支持单个 JSON 代码块。缺少必填字段、类型错误、多余字段、重复键或附带解释文字都会导致本轮失败。校验失败不产生可读结果，也不会自动重试 SSH。请通过 Pydantic 字段约束和校验器表达业务要求，格式通过不代表内容正确。建议校验器保持无副作用。
- 订阅 SSE 收到结束信号后读取结果。后端校验当前用户、工具、动作及运行状态。未完成、失败、取消或输出类型不匹配时返回 409。工具无需读取聊天历史、解析最后一条消息或依赖调试开关。框架不根据模型输出自动修改业务状态。
- 前端复用 `ConversationView` 时，可在 `entry.structured` 传入 `{ path, label, Result }`。选择结构化输出后调用 `path`，工具自己的 `Result` 组件接收 `runId`，向工具后端请求可公开展示的内容。见 [检查报告卡片](../tools/agent_demo/frontend/index.tsx)。

## 4. 复用界面或单独订阅事件

```tsx
import { ConversationView, type AgentEntry } from '../../../frontend/src/shared/agent/ConversationView';
import manifest from '../manifest.json';

const action = manifest.agentActions[0];
const entry: AgentEntry = {
  id: manifest.id,
  title: manifest.name,
  path: manifest.api.prefix + '/runs',
  modes: action.conversationModes as AgentEntry['modes'],
  retention: action.retention,
  ssh: action.ssh,
  presets: [{ label: '磁盘用量', text: '运行 df -h，总结各分区使用情况。' }],
};

export default function Diagnose() {
  return <ConversationView entry={entry} />;
}
```

自定义界面可用同一模块的 `useAgentRun(runId, refresh)`。保持 `refresh` 引用稳定，完成时重新读取详情。使用以下接口时沿用平台登录 Cookie。

| 接口 | 用途 |
| --- | --- |
| `POST /api/settings/agent-profiles/{pid}/test` | 传入 `{"model":"模型 ID"}` 进行单模型测试，省略时测试默认模型 |
| `GET /api/settings/agent-debug` | 登录后查询全局调试开关，管理员用 PUT 提交 `{"enabled":true}` 或关闭 |
| `GET /api/conversations/{cid}/context` | 仅开关开启时返回当前用户自己的对话上下文快照。可传 runId 选择轮次，默认最近一轮。返回结构化数据，禁止缓存 |
| `GET /api/conversations` 和 `GET /api/conversations/{cid}` | 当前用户的历史和详情，包含最新运行状态 |
| `GET /api/agent/runs/{rid}/events` | SSE，返回进度、流式正文、待审批项或结束信号 |
| `POST /api/agent/runs/{rid}/decision` | 提交 `approvalId` 和布尔值 `allow`。审批仅对本次命令有效 |
| `POST /api/agent/runs/{rid}/cancel` | 停止本轮。已发出的命令可能仍在远端执行 |
| `GET /api/conversations/{cid}/messages/{seq}/delivery` | 用户主动展开后读取已确认发送的工具结果 |
| `POST /api/conversations/{cid}/compact` | 传 `profileId`，手动压缩 |
| `POST /api/conversations/{cid}/restore` 或 `/copy` | 恢复上一版上下文或复制对话 |
| `POST /api/conversations/cleanup` | 按 UTC 最后活跃日期预览，携带预览返回的 `selection` 提交删除，跳过活跃和已更新对话 |

SSH 命令结果会自动发送到所选模型服务，包含标准输出、错误输出和退出码，不做内容脱敏。一个任务内的命令逐条处理。审批等待上限 5 分钟，单条远程命令读取上限 60 秒，输出合计上限 512 KiB，整轮上限 15 分钟。输出超限时任务失败，请缩小查询范围。

## 5. 数据与生命周期

- `STORAGE_DIR/data/platform.db` 默认保存按用户隔离的模型配置。API Key 以 Fernet 密文存放。首次使用自动生成 `STORAGE_DIR/data/agent.key`，应限制文件权限并安全备份。丢失密钥后需要重新填写 API Key。运行时共享缓存位于 `data/agent-runtime/`。
- `STORAGE_DIR/user_data/<uid>/conversations/` 存放 `data.db` 和 `sessions/<cid>/`。消息、摘要和命令结果可能含原始敏感内容，应保护磁盘和备份。清理某个工具不会删除对话。
- 创建时记录发起者、来源工具、临时标记、时间、复制来源及位置。每轮单独记录工具、动作、模型和目标。继续使用相同对话及 SDK 会话 ID，复制建立独立 ID，删除原对话不影响副本。
- 临时对话按最后活跃时间滚动 24 小时，到期后不可再选。启动和每隔 10 分钟清理，跳过执行及审批中的对话。历史清理入口在「设置 → 个人 → 对话存储空间」。
- 每次发送前按消息字节估算上下文用量，达到配置窗口的 80% 时尝试自动压缩。压缩保留最近一轮，将更早内容汇总为可查看的摘要。原消息仍保留，上一版在窗口允许时可恢复。估算值仅用于窗口管理。

调试开关默认关闭，保存在 `platform_settings`。开关控制读取权限。新运行的系统提示词保存在用户会话库中，随对话一起删除。成功收到模型响应后，model_inputs 记录历史消息截止位置、当时的摘要引用、可用工具定义和后续工具交互的增量。调试页分别显示按轮输入、当前上下文和完整记录。旧普通对话缺少的提示词仅按当前模板展示参考，不会回写历史。调试界面不包含 HTTP 鉴权头或模型内部推理字段。窗口激活时或每 15 秒检查开关，服务端在每次查看时检查开关及用户归属。界面不读取个人配置中的密钥或 SSH 凭据，用户输入和已发送的命令输出仍可能包含敏感内容。

## 验证

在项目根目录使用独立数据目录运行验证。测试通过本机 Paramiko SSH 服务和模拟模型响应验证实际 SDK 循环，不需要个人密钥或外部主机。

```bash
export STORAGE_DIR="$(mktemp -d)"
export PLATFORM_DB_PATH="$STORAGE_DIR/data/platform.db"
export WIDGET_LAYOUT_PATH="$STORAGE_DIR/data/widget_layout.json"
python -m pytest -q tools/agent_demo/tests
python scripts/check_tools.py
npm --prefix frontend run build
```

确认 SDK 往返用例执行成功且没有因缺少可选依赖跳过。手动验证时可从普通对话开始，进入演示工具继续同一对话，先查询磁盘，再拒绝一次日志查询，然后回到对话页面追问。检查对话 ID 保持一致、拒绝的命令没有执行，普通对话只分析历史。

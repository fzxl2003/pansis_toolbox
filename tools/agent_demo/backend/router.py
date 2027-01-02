from typing import Literal

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from backend.app.core.config import get_settings
from backend.app.core.security import require_user
from backend.app.services import agent_service

router = APIRouter()


class InspectionReport(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    severity: Literal["normal", "attention", "critical", "unknown"] = Field(
        description="根据证据评估。没有足够的执行结果时必须填 unknown"
    )
    summary: str = Field(min_length=1, max_length=800, description="简短的中文结论")
    findings: list[str] = Field(
        max_length=10, description="从实际输出得到的证据，未取得数据时填空数组"
    )
    suggestions: list[str] = Field(max_length=10, description="后续建议，仅作展示")


@router.post("/runs")
def diagnose(request: Request, body: agent_service.Turn):
    return agent_service.start(
        require_user(request),
        body,
        token=request.cookies.get(get_settings().session_cookie_name),
        tool_id="agent_demo",
        action_id="diagnose",
    )


@router.post("/reports")
def report(request: Request, body: agent_service.Turn):
    return agent_service.start(
        require_user(request),
        body,
        token=request.cookies.get(get_settings().session_cookie_name),
        tool_id="agent_demo",
        action_id="diagnose",
        output_schema=InspectionReport,
        show_output=False,
    )


@router.get("/reports/{run_id}")
def read_report(request: Request, response: Response, run_id: str):
    report = agent_service.get_result(
        require_user(request),
        run_id,
        tool_id="agent_demo",
        action_id="diagnose",
        output_schema=InspectionReport,
    )
    # Only this tool decides which values to send to its frontend.
    response.headers["Cache-Control"] = "private, no-store"
    return {
        "status": {
            "normal": "正常",
            "attention": "需关注",
            "critical": "高风险",
            "unknown": "数据不足",
        }[report.severity],
        "summary": report.summary,
        "findings": report.findings,
        "suggestions": report.suggestions,
    }

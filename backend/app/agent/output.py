"""Tool-defined output types. Model replies are data, never executable actions."""

import json
import math
import re
from typing import TypeVar

from pydantic import BaseModel

from backend.app.core.errors import ToolboxError

Model = TypeVar("Model", bound=BaseModel)


def instruction(schema: type[BaseModel]) -> str:
    definition = json.dumps(schema.model_json_schema(), ensure_ascii=False)
    return (
        "\n如需调用工具，请正常使用工具调用协议。仅在最终回答时生成一个符合下列 JSON Schema 的 JSON 值。"
        "不要输出 Markdown、解释或额外字段。历史回答仅供参考。\n" + definition
    )


def _unique_fields(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result


def _invalid_number(value):
    raise ValueError("non-finite number")


def _finite_float(value):
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("non-finite number")
    return number


def parse(text: str, schema: type[Model]) -> tuple[str, Model]:
    # Accept a single fenced response, but never extract a fragment from prose.
    data = text.strip()
    fence = re.fullmatch(r"```(?:json)?\s*\n(.*?)\n\s*```", data, re.S | re.I)
    if fence:
        data = fence.group(1)
    try:
        json.loads(
            data,
            object_pairs_hook=_unique_fields,
            parse_constant=_invalid_number,
            parse_float=_finite_float,
        )
        # Preserve the validated input so retrieval does not re-apply model
        # validators to already transformed fields or serialized aliases.
        return data, schema.model_validate_json(data, strict=True, extra="forbid")
    except (ValueError, RecursionError):
        # Pydantic errors may include the complete private input.
        raise ToolboxError(
            "INVALID_OUTPUT", "模型返回的数据不符合工具要求，未采用本次结果", 502
        ) from None

import math
from typing import Annotated

from pydantic import BeforeValidator, Field


def serializable_number(value: object) -> object:
    # Keep rejected NaN/Infinity values serializable in FastAPI's 422 response.
    if isinstance(value, float) and not math.isfinite(value):
        return str(value)
    return value


PositiveQuantity = Annotated[
    float, Field(gt=0, allow_inf_nan=False), BeforeValidator(serializable_number)
]
NonNegativeQuantity = Annotated[
    float, Field(ge=0, allow_inf_nan=False), BeforeValidator(serializable_number)
]

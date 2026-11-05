# -*- coding: utf-8 -*-
"""기관 모듈 adapter 패키지"""
from .base import ModuleCallError
from .judge import judge_adapter
from .safety_guideline import safety_guideline_adapter

ALL_ADAPTERS = [safety_guideline_adapter, judge_adapter]

__all__ = [
    "ModuleCallError",
    "ALL_ADAPTERS",
    "safety_guideline_adapter",
    "judge_adapter",
]

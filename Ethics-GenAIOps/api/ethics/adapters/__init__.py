# -*- coding: utf-8 -*-
"""기관 모듈 adapter 패키지"""
from .base import ModuleCallError
from .dataops import dataops_adapter
from .judge import judge_adapter
from .persona import persona_adapter
from .router import router_adapter
from .safety_guideline import safety_guideline_adapter

ALL_ADAPTERS = [router_adapter, safety_guideline_adapter, persona_adapter, judge_adapter, dataops_adapter]

__all__ = [
    "ModuleCallError",
    "ALL_ADAPTERS",
    "router_adapter",
    "safety_guideline_adapter",
    "persona_adapter",
    "judge_adapter",
    "dataops_adapter",
]

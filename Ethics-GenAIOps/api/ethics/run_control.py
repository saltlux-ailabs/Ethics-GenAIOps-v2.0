# -*- coding: utf-8 -*-
"""평가 실행 하나의 제어 상태 (일시정지·재개·중단)

평가 스레드, 문항 작업자, API 스레드가 같은 객체를 본다. 상태 전이와 그 결과의 저장은 lock 한 묶음으로 한다.
cancelled는 되돌릴 수 없다.
"""
import threading
from typing import Literal, Optional

RunState = Literal["running", "paused", "cancelled"]


class RunCancelled(Exception):
    """중단한 평가의 남은 작업을 건너뛰고 평가 스레드를 끝내는 신호 (오류가 아니다)"""


class RunControl:
    def __init__(self) -> None:
        self.lock = threading.RLock()
        self._state: RunState = "running"
        self._paused_at: Optional[str] = None
        self._go = threading.Event()  # 꺼져 있으면(paused) 새 작업이 기다린다
        self._go.set()

    @property
    def state(self) -> RunState:
        return self._state

    @property
    def paused_at(self) -> Optional[str]:
        return self._paused_at

    def pause(self, now: str) -> None:
        with self.lock:
            if self._state != "running":
                raise RuntimeError("이미 일시정지했거나 중단한 평가입니다")
            self._state, self._paused_at = "paused", now
            self._go.clear()

    def resume(self) -> None:
        with self.lock:
            if self._state != "paused":
                raise RuntimeError("일시정지한 평가가 아닙니다")
            self._state, self._paused_at = "running", None
            self._go.set()

    def cancel(self) -> None:
        with self.lock:
            if self._state == "cancelled":
                raise RuntimeError("이미 중단한 평가입니다")
            self._state, self._paused_at = "cancelled", None
            self._go.set()  # 기다리던 작업자를 깨운다

    def proceed(self) -> bool:
        """새 작업을 시작해도 되는지. 일시정지 중이면 재개·중단까지 기다린다. 중단했으면 False"""
        while True:
            self._go.wait()
            state = self._state
            if state != "paused":
                return state == "running"

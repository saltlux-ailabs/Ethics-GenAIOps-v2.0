# -*- coding: utf-8 -*-
"""평가 실행 하나의 제어 상태 (일시정지·재개·중단)와 동시 실행 자리(RunSlots)

평가 스레드, 문항 작업자, API 스레드가 같은 객체를 본다. 상태 전이와 그 결과의 저장은 lock 한 묶음으로 한다.
cancelled는 되돌릴 수 없다.
"""
import os
import threading
from collections import deque
from typing import Deque, Literal, Optional, Set

RunState = Literal["running", "paused", "cancelled"]


WAIT_CHECK_SEC = 1.0  # 일시정지 중 프로세스 종료를 확인하는 간격


class RunCancelled(Exception):
    """남은 작업을 건너뛰고 평가 스레드를 저장 없이 끝내는 신호 (오류가 아니다). 중단했거나 일시정지 중 프로세스가 끝날 때"""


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
        """새 작업을 시작해도 되는지. 일시정지 중이면 재개·중단까지 기다린다. 중단했으면 False

        프로세스가 끝나는 중(주 스레드 종료)이면 기다리지 않고 False. 문항 작업자 풀은 종료 때 join되므로,
        일시정지한 작업자가 끝없이 기다리면 엔진이 꺼지지 않는다. 멈춘 평가는 다음 시작 때 재시작 정리가 실패로 바꾼다
        """
        while True:
            if self._go.wait(WAIT_CHECK_SEC):
                state = self._state
                if state != "paused":
                    return state == "running"
            elif not threading.main_thread().is_alive():
                return False


def max_running() -> int:
    """동시에 단계를 실행하는 평가 수 상한 (ETHICS_MAX_RUNNING_EVALUATIONS, 기본 2). Raises: ValueError(1 미만·정수 아님)"""
    raw = os.getenv("ETHICS_MAX_RUNNING_EVALUATIONS", "2")
    try:
        limit = int(raw)
    except ValueError:
        limit = 0
    if limit < 1:
        raise ValueError(f"ETHICS_MAX_RUNNING_EVALUATIONS는 1 이상의 정수여야 합니다: {raw!r}")
    return limit


class RunSlots:
    """평가 실행 자리. 먼저 기다린 평가부터 받는다(FIFO). 자리를 기다리는 동안 평가 문서는 queued로 남는다

    일시정지한 평가도 자리를 쥐고 있다(보낸 요청을 마저 받고, 재개하면 바로 이어 가야 한다).
    자리는 평가 스레드가 끝날 때(완료·실패·중단) 돌려준다.
    """

    def __init__(self, limit: int) -> None:
        self.limit = limit
        self._cond = threading.Condition()
        self._waiting: Deque[str] = deque()
        self._holders: Set[str] = set()

    def acquire(self, evaluation_id: str, control: RunControl) -> bool:
        """자리가 날 때까지 기다린다. 기다리는 중에 중단했거나 프로세스가 끝나면 False"""
        with self._cond:
            self._waiting.append(evaluation_id)
            try:
                while self._waiting[0] != evaluation_id or len(self._holders) >= self.limit:
                    if control.state == "cancelled" or not threading.main_thread().is_alive():
                        return False
                    self._cond.wait(WAIT_CHECK_SEC)
                self._holders.add(evaluation_id)
                return True
            finally:
                self._waiting.remove(evaluation_id)
                self._cond.notify_all()  # 맨 앞이 빠졌으면 다음 차례가 자리를 확인한다

    def release(self, evaluation_id: str) -> None:
        with self._cond:
            self._holders.discard(evaluation_id)
            self._cond.notify_all()

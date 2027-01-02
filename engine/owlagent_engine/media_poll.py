"""轮询只读同一个任务。有效进度可以延长等待，重复的查询结果不可以。"""


class MediaPollWindow:
    _QUEUED = {"queued", "queueing", "pending", "preparing", "submitted", "created", "waiting"}
    _RUNNING = {"running", "processing", "in_progress", "generating", "rendering"}
    _READY = {"success", "succeeded", "completed"}

    def __init__(self, idle_seconds, clock, on_progress=None):
        self._clock = clock
        self._idle = idle_seconds
        self._notify = on_progress
        self.started = self.last_advance = clock()
        self._phase = 0
        self.percent = -1

    def remaining(self):
        return max(0, self.last_advance + self._idle - self._clock())

    def observe(self, state, progress=None):
        state = str(state or "").lower()
        phase = (3 if state in self._READY else 2 if state in self._RUNNING
                 else 1 if state in self._QUEUED else 0)
        try:
            # 仅认有效百分数。噪声、小数抖动、NaN 和回退都不能无限延长等待。
            value = float(str(progress).strip().removesuffix("%"))
            pct = int(value) if 0 <= value <= 100 else 0
        except (TypeError, ValueError, OverflowError):
            pct = 0
        advanced = phase > self._phase and (self._phase > 0 or phase == 3)
        if pct > max(0, self.percent) or advanced:
            self.last_advance = self._clock()
        self._phase = max(self._phase, phase)
        if pct > self.percent:
            self.percent = pct
            if callable(self._notify):
                try:
                    self._notify(pct)
                except Exception:  # 展示进度失败不能丢弃已经提交的任务
                    pass

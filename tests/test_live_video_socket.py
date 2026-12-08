from flask import Flask
from flask_socketio import SocketIO

import phase_live


class _Session:
    id = "live-socket-test"
    status = "STREAMING"

    def __init__(self):
        self.metrics = {}

    def increment_metric(self, key, value=1):
        self.metrics[key] = self.metrics.get(key, 0) + value

    def update_metrics(self, key, value):
        self.metrics.setdefault(key, []).append(value)


def _client(monkeypatch, session):
    app = Flask(__name__)
    socketio = SocketIO(app, async_mode="threading")
    phase_live.init_socketio_events(socketio)
    monkeypatch.setattr(
        phase_live.PresentationSession,
        "get_by_id",
        staticmethod(lambda _session_id: session),
    )
    client = socketio.test_client(app, namespace="/ws/live-session")
    return client


def test_video_frame_recovers_after_processing_error_and_emits_feedback(monkeypatch):
    session = _Session()
    client = _client(monkeypatch, session)
    metrics = {
        "face_detected": True,
        "eye_contact": 82,
        "posture": 91,
        "head_movement": 88,
        "confidence": 87,
        "gaze_calibration_status": "calibrated",
        "hint": "Face, gaze and upper-body landmarks are tracked.",
        "facial_blendshapes": {"mouthSmileLeft": 0.72},
        "metric_confidence": {"eye_contact": 85, "posture": 96, "head_movement": 90},
    }
    results = iter([RuntimeError("detector failure"), metrics])

    def analyze(*_args):
        result = next(results)
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(phase_live, "analyze_webcam_frame", analyze)

    try:
        failed_ack = client.emit(
            "video_frame",
            {"session_id": session.id, "frame": "frame", "frame_id": 1},
            namespace="/ws/live-session",
            callback=True,
        )
        assert failed_ack["reason"] == "processing_error"
        assert not phase_live._frame_processing_lock.locked()
        assert session.id not in phase_live._active_frame_sessions

        ack = client.emit(
            "video_frame",
            {"session_id": session.id, "frame": "frame", "frame_id": 2},
            namespace="/ws/live-session",
            callback=True,
        )
        assert ack == {"frame_id": 2, "dropped": False}
        events = client.get_received(namespace="/ws/live-session")
        feedback = next(event["args"][0] for event in events if event["name"] == "realtime_feedback")
        assert feedback["frame_id"] == 2
        assert feedback["eye_contact"] == 82
        assert feedback["posture"] == 91
        assert feedback["head_movement"] == 88
        assert feedback["facial_blendshapes"] == {"mouthSmileLeft": 0.72}
    finally:
        client.disconnect(namespace="/ws/live-session")


def test_video_frame_is_rejected_without_waiting_when_processing_is_busy(monkeypatch):
    session = _Session()
    client = _client(monkeypatch, session)
    phase_live._frame_processing_lock.acquire()

    try:
        ack = client.emit(
            "video_frame",
            {"session_id": session.id, "frame": "frame", "frame_id": 3},
            namespace="/ws/live-session",
            callback=True,
        )
        assert ack["dropped"] is True
        assert ack["reason"] == "busy"
        assert ack["retry_after_ms"] == 500
    finally:
        phase_live._frame_processing_lock.release()
        client.disconnect(namespace="/ws/live-session")

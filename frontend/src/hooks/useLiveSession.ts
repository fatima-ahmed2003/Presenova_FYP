import { useState, useEffect, useRef } from 'react';
import { io, Socket } from 'socket.io-client';
import { API_BASE_URL, submitPresentationSession } from '../services/api';
import type { LiveVisionAnalyzer, LiveVisionMetrics } from '../services/liveVision';

export type SessionStatus = 'IDLE' | 'CONNECTING' | 'STREAMING' | 'INTERRUPTED_Q&A' | 'REPORT_GENERATING' | 'FINISHED';
export type LiveConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
export type VisualAnalysisStatus =
  | 'initializing'
  | 'processing'
  | 'ready'
  | 'face_not_detected'
  | 'upper_body_not_visible'
  | 'tracking_insufficient'
  | 'landmarks_unavailable'
  | 'invalid_frame'
  | 'server_error'
  | 'stale';

export interface RealtimeFeedback {
  eyeContact: number | null;
  posture: number | null;
  headMovement: number | null;
  gazeCalibrationStatus: 'calibrating' | 'calibrated' | 'unavailable';
  faceDetected: boolean;
  hint: string;
  confidence: number | null;
  emotion: string;
  facialBlendshapes: Record<string, number> | null;
  metricConfidence: { eyeContact: number | null; posture: number | null; headMovement: number | null };
  analysisStatus: VisualAnalysisStatus;
  lastFeedbackAt: number | null;
  measurementsStale: boolean;
  metricStale: {
    eyeContact: boolean;
    posture: boolean;
    headMovement: boolean;
    confidence: boolean;
    facialBlendshapes: boolean;
  };
}

export interface UseLiveSessionProps {
  userId: string;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  videoOnly?: boolean;
}

interface MicrophoneAcquisition {
  promise: Promise<MediaStream>;
  stream: MediaStream | null;
  leases: number;
  settled: boolean;
}

type LiveVisionWorkerMessage =
  | { type: 'ready'; readiness: { faceLandmarker: boolean; poseLandmarker: boolean; warning: string | null } }
  | { type: 'result'; requestId: number; inferenceMs: number; result: LiveVisionMetrics }
  | { type: 'error'; requestId?: number; message: string };

const staleMetricFlags = (feedback: RealtimeFeedback) => ({
  eyeContact: feedback.metricStale.eyeContact || feedback.eyeContact !== null,
  posture: feedback.metricStale.posture || feedback.posture !== null,
  headMovement: feedback.metricStale.headMovement || feedback.headMovement !== null,
  confidence: feedback.metricStale.confidence || feedback.confidence !== null,
  facialBlendshapes: feedback.metricStale.facialBlendshapes || feedback.facialBlendshapes !== null,
});

export const useLiveSession = ({ userId, videoRef, videoOnly = false }: UseLiveSessionProps) => {
  const [status, setStatus] = useState<SessionStatus>('IDLE');
  const statusRef = useRef<SessionStatus>('IDLE');
  useEffect(() => {
    statusRef.current = status;
  }, [status]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [currentQuestion, setCurrentQuestion] = useState<string | null>(null);
  const [realtimeFeedback, setRealtimeFeedback] = useState<RealtimeFeedback>({
    eyeContact: null,
    posture: null,
    headMovement: null,
    gazeCalibrationStatus: 'unavailable',
    faceDetected: false,
    hint: 'Preparing session...',
    confidence: null,
    emotion: 'N/A',
    facialBlendshapes: null,
    metricConfidence: { eyeContact: null, posture: null, headMovement: null },
    analysisStatus: 'initializing',
    lastFeedbackAt: null,
    measurementsStale: false,
    metricStale: {
      eyeContact: false,
      posture: false,
      headMovement: false,
      confidence: false,
      facialBlendshapes: false,
    },
  });
  const [micActive, setMicActive] = useState(false);
  const [micEnabled, setMicEnabled] = useState(true);
  const [micLoading, setMicLoading] = useState(false);
  const [micError, setMicError] = useState<string | null>(null);
  const [micRetryKey, setMicRetryKey] = useState(0);
  const [hasHistory, setHasHistory] = useState(false);
  const [historySummary, setHistorySummary] = useState<any>(null);
  const [finalReport, setFinalReport] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<LiveConnectionStatus>('disconnected');
  const [connectionError, setConnectionError] = useState<string | null>(null);
  // FIX: true until the backend tells us otherwise, so we don't flash a
  // warning before session_started arrives. Reflects whether GROQ_API_KEY is
  // configured server-side (speech-to-text availability for WPM/fillers/pitch).
  const [sttAvailable, setSttAvailable] = useState(true);

  const clearVisualFeedback = (hint = 'Initializing visual analysis.') => {
    setRealtimeFeedback({
      eyeContact: null,
      posture: null,
      headMovement: null,
      gazeCalibrationStatus: 'unavailable',
      faceDetected: false,
      hint,
      confidence: null,
      emotion: 'N/A',
      facialBlendshapes: null,
      metricConfidence: { eyeContact: null, posture: null, headMovement: null },
      analysisStatus: 'initializing',
      lastFeedbackAt: null,
      measurementsStale: false,
      metricStale: {
        eyeContact: false,
        posture: false,
        headMovement: false,
        confidence: false,
        facialBlendshapes: false,
      },
    });
  };

  const socketRef = useRef<Socket | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const sessionStartTimerRef = useRef<any>(null);
  const sessionStartAttemptRef = useRef(0);
  const sentStartAttemptRef = useRef(0);
  const pendingStartRef = useRef<{ attempt: number; payload: { user_id: string; topic: string } } | null>(null);
  const isFinishingRef = useRef(false);
  const videoIntervalRef = useRef<any>(null);
  const lastFeedbackFrameRef = useRef(0);
  const visualAnalysisStartedAtRef = useRef<number | null>(null);
  const visionWorkerRef = useRef<Worker | null>(null);
  const visionWorkerDisabledRef = useRef(false);
  const visionFallbackRef = useRef<LiveVisionAnalyzer | null>(null);
  const visionInitializedRef = useRef(false);
  const visionReadyRef = useRef(false);
  const visionInFlightRef = useRef(false);
  const visionCaptureActiveRef = useRef(false);
  const visionRequestIdRef = useRef(0);
  const visionRequestSessionRef = useRef<string | null>(null);
  const visionWatchdogRef = useRef<any>(null);
  const pendingVisionInferenceRef = useRef<Promise<void> | null>(null);
  const resolvePendingVisionRef = useRef<(() => void) | null>(null);
  const scheduleVisionFrameRef = useRef<(delay?: number) => void>(() => undefined);
  const latestVisualMetricsRef = useRef<(LiveVisionMetrics & { session_id: string }) | null>(null);
  const lastVisualReportAtRef = useRef(0);
  const lastVisualUiUpdateAtRef = useRef(0);
  const browserVisionHandlerRef = useRef<(metrics: LiveVisionMetrics) => void>(() => undefined);
  const workerMessageHandlerRef = useRef<(message: LiveVisionWorkerMessage) => void>(() => undefined);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioIntervalRef = useRef<any>(null);
  const audioStreamRef = useRef<MediaStream | null>(null);
  const audioRmsIntervalRef = useRef<any>(null);
  const audioRmsSamplesRef = useRef<number[]>([]);
  const audioContextRef = useRef<AudioContext | null>(null);
  const microphoneRequestRef = useRef<MicrophoneAcquisition | null>(null);

  const releaseMicrophoneAcquisition = (acquisition: MicrophoneAcquisition, releaseAll = false) => {
    acquisition.leases = releaseAll ? 0 : Math.max(0, acquisition.leases - 1);
    if (acquisition.leases === 0) {
      if (acquisition.stream) {
        acquisition.stream.getTracks().forEach((track) => track.stop());
        if (audioStreamRef.current === acquisition.stream) audioStreamRef.current = null;
      }
      if (acquisition.settled && microphoneRequestRef.current === acquisition) {
        microphoneRequestRef.current = null;
      }
    }
  };

  const reportVisualMetrics = (metrics: LiveVisionMetrics, force = false) => {
    const activeSessionId = sessionIdRef.current;
    if (!activeSessionId) return;
    const payload = { ...metrics, session_id: activeSessionId };
    latestVisualMetricsRef.current = payload;
    const socket = socketRef.current;
    if (!socket?.connected || (!force && Date.now() - lastVisualReportAtRef.current < 500)) return;
    lastVisualReportAtRef.current = Date.now();
    socket.emit('visual_metrics', payload, (ack: { accepted?: boolean } | undefined) => {
      if (ack?.accepted !== true) {
        console.warn('Live Coach browser metrics were not saved to the session report.');
      }
    });
  };

  const flushVisualMetrics = () => new Promise<void>((resolve) => {
    const payload = latestVisualMetricsRef.current;
    const socket = socketRef.current;
    if (!payload || !socket?.connected) {
      resolve();
      return;
    }
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve();
    }, 1500);
    socket.emit('visual_metrics', payload, (ack: { accepted?: boolean } | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ack?.accepted !== true) console.warn('Final browser visual metrics were not acknowledged.');
      resolve();
    });
  });

  const applyBrowserMetrics = (metrics: LiveVisionMetrics) => {
    const finiteNumber = (value: number | null) =>
      typeof value === 'number' && Number.isFinite(value) ? value : null;
    const eyeContact = finiteNumber(metrics.eye_contact);
    const posture = finiteNumber(metrics.posture);
    const headMovement = finiteNumber(metrics.head_movement);
    const confidence = finiteNumber(metrics.confidence);
    const blendshapes = metrics.facial_blendshapes
      ? Object.fromEntries(Object.entries(metrics.facial_blendshapes).filter(([, value]) =>
        Number.isFinite(value)
      ))
      : null;
    const hasBlendshapes = !!blendshapes && Object.keys(blendshapes).length > 0;

    const now = Date.now();
    if (now - lastVisualUiUpdateAtRef.current >= 200) {
      lastVisualUiUpdateAtRef.current = now;
      setRealtimeFeedback((current) => {
        const metricStale = {
          eyeContact: eyeContact === null ? current.metricStale.eyeContact || current.eyeContact !== null : false,
          posture: posture === null ? current.metricStale.posture || current.posture !== null : false,
          headMovement: headMovement === null ? current.metricStale.headMovement || current.headMovement !== null : false,
          confidence: confidence === null ? current.metricStale.confidence || current.confidence !== null : false,
          facialBlendshapes: !hasBlendshapes
            ? current.metricStale.facialBlendshapes || current.facialBlendshapes !== null
            : false,
        };
        return {
          ...current,
          eyeContact: eyeContact ?? current.eyeContact,
          posture: posture ?? current.posture,
          headMovement: headMovement ?? current.headMovement,
          confidence: confidence ?? current.confidence,
          facialBlendshapes: hasBlendshapes ? blendshapes : current.facialBlendshapes,
          faceDetected: metrics.face_detected,
          gazeCalibrationStatus: metrics.gaze_calibration_status,
          metricConfidence: {
            eyeContact: finiteNumber(metrics.metric_confidence.eye_contact) ?? current.metricConfidence.eyeContact,
            posture: finiteNumber(metrics.metric_confidence.posture) ?? current.metricConfidence.posture,
            headMovement: finiteNumber(metrics.metric_confidence.head_movement) ?? current.metricConfidence.headMovement,
          },
          analysisStatus: metrics.analysis_status,
          hint: metrics.hint,
          lastFeedbackAt: now,
          metricStale,
          measurementsStale: Object.values(metricStale).some(Boolean),
        };
      });
    }
    reportVisualMetrics(metrics);
  };
  browserVisionHandlerRef.current = applyBrowserMetrics;

  const finishVisionRequest = () => {
    if (visionWatchdogRef.current) {
      clearTimeout(visionWatchdogRef.current);
      visionWatchdogRef.current = null;
    }
    visionInFlightRef.current = false;
    resolvePendingVisionRef.current?.();
    resolvePendingVisionRef.current = null;
    pendingVisionInferenceRef.current = null;
    visionRequestSessionRef.current = null;
  };

  workerMessageHandlerRef.current = (message) => {
    if (message.type === 'ready') {
      if (visionWatchdogRef.current) clearTimeout(visionWatchdogRef.current);
      visionWatchdogRef.current = null;
      visionReadyRef.current = true;
      setRealtimeFeedback((current) => ({
        ...current,
        analysisStatus: 'initializing',
        hint: message.readiness.warning
          ? `Browser analysis is ready with a detector unavailable: ${message.readiness.warning}`
          : 'Browser visual models are ready; waiting for a valid camera frame.',
      }));
      scheduleVisionFrameRef.current(0);
      return;
    }
    if (message.type === 'result') {
      if (message.requestId !== visionRequestIdRef.current) return;
      const requestSessionId = visionRequestSessionRef.current;
      finishVisionRequest();
      if (requestSessionId !== sessionIdRef.current) {
        scheduleVisionFrameRef.current(0);
        return;
      }
      browserVisionHandlerRef.current(message.result);
      const targetPeriod = Math.max(100, Math.min(200, message.inferenceMs * 1.5));
      const nextDelay = Math.max(0, targetPeriod - message.inferenceMs);
      scheduleVisionFrameRef.current(nextDelay);
      return;
    }
    if (message.requestId !== undefined && message.requestId !== visionRequestIdRef.current) return;
    if (message.requestId !== undefined) finishVisionRequest();
    else {
      if (visionWatchdogRef.current) clearTimeout(visionWatchdogRef.current);
      visionWatchdogRef.current = null;
      visionWorkerRef.current?.terminate();
      visionWorkerRef.current = null;
      visionWorkerDisabledRef.current = true;
      visionReadyRef.current = false;
      visionInitializedRef.current = false;
    }
    setRealtimeFeedback((current) => {
      const metricStale = staleMetricFlags(current);
      return {
        ...current,
        analysisStatus: 'landmarks_unavailable',
        hint: `Browser visual analysis is unavailable: ${message.message}`,
        metricStale,
        measurementsStale: Object.values(metricStale).some(Boolean),
      };
    });
    scheduleVisionFrameRef.current(1000);
  };

  const clearSessionStartTimer = () => {
    if (sessionStartTimerRef.current) {
      clearTimeout(sessionStartTimerRef.current);
      sessionStartTimerRef.current = null;
    }
  };

  const failSessionStart = (message: string) => {
    if (statusRef.current !== 'CONNECTING') return;
    clearSessionStartTimer();
    pendingStartRef.current = null;
    socketRef.current?.disconnect();
    socketRef.current = null;
    setConnectionStatus('disconnected');
    statusRef.current = 'IDLE';
    setError(message);
    setStatus('IDLE');
  };

  const handleSessionStarted = (data: any) => {
    if (statusRef.current !== 'CONNECTING') return;
    if (data?.status === 'success' && typeof data.session_id === 'string' && data.session_id) {
      clearSessionStartTimer();
      pendingStartRef.current = null;
      sessionIdRef.current = data.session_id;
      setSessionId(data.session_id);
      setHasHistory(data.has_history === true);
      setHistorySummary(data.history_summary || null);
      setSttAvailable(data.stt_available !== false);
      statusRef.current = 'STREAMING';
      setStatus('STREAMING');
      return;
    }
    failSessionStart(data?.message || 'The Live Coach server rejected the session request. Please try again.');
  };

  const emitStartSession = (socket: Socket, attempt: number) => {
    const pending = pendingStartRef.current;
    if (!pending || pending.attempt !== attempt || sentStartAttemptRef.current === attempt || !socket.connected) return;
    sentStartAttemptRef.current = attempt;
    socket.emit('start_session', pending.payload, (ack: any) => {
      if (ack) handleSessionStarted(ack);
    });
  };

  // Initialize socket connection
  const connectSocket = () => {
    if (socketRef.current) {
      if (socketRef.current.connected) {
        setConnectionStatus('connected');
      } else {
        setConnectionStatus('reconnecting');
        socketRef.current.connect();
      }
      return;
    }

    setConnectionStatus('connecting');
    setConnectionError(null);

    const socketHost = API_BASE_URL.startsWith('http')
      ? API_BASE_URL.replace(/\/api\/?$/, '')
      : window.location.origin;

    const isLocalDev =
      typeof window !== 'undefined' &&
      (window.location.hostname === 'localhost' ||
       window.location.hostname === '127.0.0.1' ||
       window.location.hostname === '::1');
    const isPresenovaAndroidApp = typeof window !== 'undefined' && Boolean((window as any).PresenovaAuth);

    const socket = io(`${socketHost}/ws/live-session`, {
      // Polling first keeps WebView startup reliable while still upgrading to WebSocket when available.
      transports: isLocalDev || isPresenovaAndroidApp ? ['polling', 'websocket'] : ['websocket', 'polling'],
      upgrade: !isLocalDev,
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      timeout: 15000,
    });

    socket.on('connect', () => {
      console.log('Connected to live session socket namespace');
      setConnectionStatus('connected');
      setConnectionError(null);
      const pending = pendingStartRef.current;
      if (pending) emitStartSession(socket, pending.attempt);
      else if (latestVisualMetricsRef.current) reportVisualMetrics(latestVisualMetricsRef.current, true);
    });

    socket.on('session_started', handleSessionStarted);

    socket.on('realtime_feedback', (data: any) => {
      if (!data || typeof data !== 'object') {
        console.warn('Ignoring malformed Live Coach feedback payload:', data);
        return;
      }
      if (typeof data.frame_id === 'number') {
        if (data.frame_id <= lastFeedbackFrameRef.current) {
          console.warn('Ignoring stale Live Coach feedback frame:', data.frame_id);
          return;
        }
        lastFeedbackFrameRef.current = data.frame_id;
      }
      console.info('Live Coach feedback received:', {
        frameId: data.frame_id,
        faceDetected: data.face_detected === true,
        hasGaze: typeof data.eye_contact === 'number',
        hasPosture: typeof data.posture === 'number',
        hasHeadMovement: typeof data.head_movement === 'number',
        hasTrackingProxy: typeof data.confidence === 'number',
        hasBlendshapes: !!data.facial_blendshapes,
      });
      const blendshapeData = data.facial_blendshapes && typeof data.facial_blendshapes === 'object'
        ? Object.fromEntries(Object.entries(data.facial_blendshapes).filter((entry): entry is [string, number] =>
          typeof entry[1] === 'number' && Number.isFinite(entry[1])
        ))
        : null;
      const confidenceData = data.metric_confidence || {};
      const validStatuses: VisualAnalysisStatus[] = [
        'initializing',
        'processing',
        'ready',
        'face_not_detected',
        'upper_body_not_visible',
        'tracking_insufficient',
        'landmarks_unavailable',
        'invalid_frame',
        'server_error',
        'stale',
      ];
      const reportedStatus = data.processing_error
        ? 'server_error'
        : data.analysis_status === 'processing_error'
          ? 'server_error'
          : validStatuses.includes(data.analysis_status)
            ? data.analysis_status as VisualAnalysisStatus
            : data.face_detected === true
              ? data.posture == null ? 'upper_body_not_visible' : 'ready'
              : 'face_not_detected';
      const finiteNumber = (value: unknown): number | null =>
        typeof value === 'number' && Number.isFinite(value) ? value : null;
      const eyeContact = finiteNumber(data.eye_contact);
      const posture = finiteNumber(data.posture);
      const headMovement = finiteNumber(data.head_movement);
      const confidence = finiteNumber(data.confidence);
      const hasBlendshapes = !!(blendshapeData && Object.keys(blendshapeData).length);
      setRealtimeFeedback((current) => ({
        eyeContact: eyeContact ?? current.eyeContact,
        posture: posture ?? current.posture,
        headMovement: headMovement ?? current.headMovement,
        gazeCalibrationStatus: data.gaze_calibration_status === 'calibrated'
          ? 'calibrated'
          : data.gaze_calibration_status === 'calibrating' ? 'calibrating' : 'unavailable',
        faceDetected: data.face_detected === true,
        hint: typeof data.hint === 'string' && data.hint
          ? data.hint
          : 'Waiting for the next valid visual analysis result.',
        confidence: confidence ?? current.confidence,
        emotion: data.emotion || 'N/A',
        facialBlendshapes: blendshapeData && Object.keys(blendshapeData).length
          ? blendshapeData
          : current.facialBlendshapes,
        metricConfidence: {
          eyeContact: finiteNumber(confidenceData.eye_contact) ?? current.metricConfidence.eyeContact,
          posture: finiteNumber(confidenceData.posture) ?? current.metricConfidence.posture,
          headMovement: finiteNumber(confidenceData.head_movement) ?? current.metricConfidence.headMovement,
        },
        analysisStatus: reportedStatus,
        lastFeedbackAt: Date.now(),
        metricStale: {
          eyeContact: eyeContact === null && (current.metricStale.eyeContact || current.eyeContact !== null),
          posture: posture === null && (current.metricStale.posture || current.posture !== null),
          headMovement: headMovement === null && (current.metricStale.headMovement || current.headMovement !== null),
          confidence: confidence === null && (current.metricStale.confidence || current.confidence !== null),
          facialBlendshapes: !hasBlendshapes
            && (current.metricStale.facialBlendshapes || current.facialBlendshapes !== null),
        },
        measurementsStale: [
          eyeContact === null && (current.metricStale.eyeContact || current.eyeContact !== null),
          posture === null && (current.metricStale.posture || current.posture !== null),
          headMovement === null && (current.metricStale.headMovement || current.headMovement !== null),
          confidence === null && (current.metricStale.confidence || current.confidence !== null),
          !hasBlendshapes && (current.metricStale.facialBlendshapes || current.facialBlendshapes !== null),
        ].some(Boolean),
      }));
    });

    socket.on('interruption_trigger', (data: any) => {
      console.log('Panelist interruption triggered:', data.question);
      setCurrentQuestion(data.question);
      setStatus('INTERRUPTED_Q&A');
    });

    socket.on('interruption_resolved', (data: any) => {
      console.log('Interruption resolved:', data);
      setCurrentQuestion(null);
      setStatus('STREAMING');
    });

    socket.on('disconnect', (reason: string) => {
      console.log('Socket disconnected:', reason);
      if (statusRef.current === 'CONNECTING' || statusRef.current === 'STREAMING' || statusRef.current === 'INTERRUPTED_Q&A') {
        setConnectionStatus('reconnecting');
        setConnectionError('Connection lost. Reconnecting to Live Coach; browser visual tracking continues.');
        if (reason === 'io server disconnect') socket.connect();
      } else {
        setConnectionStatus('disconnected');
      }
    });

    socket.on('connect_error', (err: any) => {
      console.error('Socket connection error:', err);
      if (statusRef.current === 'CONNECTING' || statusRef.current === 'STREAMING' || statusRef.current === 'INTERRUPTED_Q&A') {
        setConnectionStatus('reconnecting');
        setConnectionError(
          typeof err?.message === 'string' && err.message
            ? `Live Coach server connection failed (${err.message}). Retrying automatically.`
            : 'Live Coach server connection failed. Retrying automatically.',
        );
      }
    });

    socketRef.current = socket;
  };

  // Start live presentation session
  const startSession = (topic: string) => {
    setError(null);
    setConnectionError(null);
    setFinalReport(null);
    setSessionId(null);
    sessionIdRef.current = null;
    const attempt = ++sessionStartAttemptRef.current;
    sentStartAttemptRef.current = 0;
    pendingStartRef.current = {
      attempt,
      payload: { user_id: userId || 'guest', topic: topic.trim() },
    };
    visionFallbackRef.current?.reset();
    visionWorkerRef.current?.postMessage({ type: 'reset' });
    latestVisualMetricsRef.current = null;
    lastVisualReportAtRef.current = 0;
    lastVisualUiUpdateAtRef.current = 0;
    lastFeedbackFrameRef.current = 0;
    isFinishingRef.current = false;
    visualAnalysisStartedAtRef.current = Date.now();
    clearVisualFeedback('Initializing visual analysis.');
    statusRef.current = 'CONNECTING';
    setStatus('CONNECTING');
    connectSocket();
    if (socketRef.current?.connected) emitStartSession(socketRef.current, attempt);
    clearSessionStartTimer();
    sessionStartTimerRef.current = window.setTimeout(() => {
      if (sessionStartAttemptRef.current === attempt) {
        failSessionStart('Live Coach did not confirm the session within 30 seconds. Please check the connection and retry.');
      }
    }, 30_000);
  };

  // Send answer to academic panelist interruption
  const sendAnswer = (answer: string) => {
    if (socketRef.current && sessionId && answer.trim()) {
      socketRef.current.emit('submit_answer', {
        session_id: sessionId,
        answer: answer,
      });
    }
  };

  // Stop session & fetch compiled report
  const stopSession = async () => {
    if (!sessionId || isFinishingRef.current) return;
    isFinishingRef.current = true;
    clearSessionStartTimer();
    pendingStartRef.current = null;
    setStatus('REPORT_GENERATING');
    
    // Clear intervals and recorder
    stopMediaStreaming();

    try {
      if (pendingVisionInferenceRef.current) {
        await Promise.race([
          pendingVisionInferenceRef.current,
          new Promise<void>((resolve) => window.setTimeout(resolve, 1500)),
        ]);
      }
      await flushVisualMetrics();
      const response = await submitPresentationSession(sessionId);
      if (response.status === 'success') {
        setFinalReport(response.report);
        setStatus('FINISHED');
      } else {
        setError(response.message || 'Failed to compile presentation report. Retry to generate the final report.');
        setStatus('REPORT_GENERATING');
        isFinishingRef.current = false;
      }
    } catch (err: any) {
      setError(err.message || 'Error compiling report. Retry to generate the final report.');
      setStatus('REPORT_GENERATING');
      isFinishingRef.current = false;
    } finally {
      // Disconnect socket
      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }
      setConnectionStatus('disconnected');
    }
  };

  const toggleMicrophone = () => {
    setMicError(null);
    setMicEnabled((enabled) => !enabled);
  };

  const retryMicrophone = () => {
    setMicError(null);
    setMicEnabled(true);
    setMicRetryKey((key) => key + 1);
  };

  const retryConnection = () => {
    setConnectionError(null);
    setConnectionStatus('connecting');
    if (socketRef.current) socketRef.current.connect();
    else connectSocket();
  };

  const stopMediaStreaming = () => {
    visionCaptureActiveRef.current = false;
    if (videoIntervalRef.current) {
      clearTimeout(videoIntervalRef.current);
      videoIntervalRef.current = null;
    }
    scheduleVisionFrameRef.current = () => undefined;
    if (audioIntervalRef.current) {
      clearInterval(audioIntervalRef.current);
      audioIntervalRef.current = null;
    }
    if (audioRmsIntervalRef.current) {
      clearInterval(audioRmsIntervalRef.current);
      audioRmsIntervalRef.current = null;
    }
    audioRmsSamplesRef.current = [];
    if (audioContextRef.current) {
      void audioContextRef.current.close().catch(() => undefined);
      audioContextRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
      mediaRecorderRef.current = null;
    }
    // ISSUE-10: Release all microphone audio tracks so hardware indicator turns off
    if (audioStreamRef.current) {
      audioStreamRef.current.getTracks().forEach((track) => track.stop());
      audioStreamRef.current = null;
    }
    if (microphoneRequestRef.current) releaseMicrophoneAcquisition(microphoneRequestRef.current, true);
    setMicActive(false);
    setMicLoading(false);
  };

  // Loop for video frames and audio chunks streaming
  useEffect(() => {
    let audioActive = true;
    let localMicrophoneAcquisition: MicrophoneAcquisition | null = null;

    const sessionActive = status === 'STREAMING' || status === 'INTERRUPTED_Q&A';
    if (sessionActive && sessionId && videoRef.current) {
      visionCaptureActiveRef.current = true;
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d', { alpha: false });
      let active = true;
      let retryAfter = 0;
      let localInferenceMs = 100;

      const scheduleNext = (delay = 150) => {
        if (!active || !visionCaptureActiveRef.current) return;
        if (videoIntervalRef.current) clearTimeout(videoIntervalRef.current);
        videoIntervalRef.current = window.setTimeout(() => {
          void captureFrame();
        }, delay);
      };
      scheduleVisionFrameRef.current = scheduleNext;

      const setVisionUnavailable = (message: string) => {
        setRealtimeFeedback((current) => {
          const metricStale = staleMetricFlags(current);
          return {
            ...current,
            analysisStatus: 'landmarks_unavailable',
            hint: message,
            metricStale,
            measurementsStale: Object.values(metricStale).some(Boolean),
          };
        });
      };

      const config = {
        wasmBasePath: new URL('mediapipe/wasm', new URL(import.meta.env.BASE_URL, window.location.href)).toString(),
        faceModelPath: new URL('models/face_landmarker.task', new URL(import.meta.env.BASE_URL, window.location.href)).toString(),
        poseModelPath: new URL('models/pose_landmarker_lite.task', new URL(import.meta.env.BASE_URL, window.location.href)).toString(),
      };

      const initializeRuntime = () => {
        if (visionInitializedRef.current || visionReadyRef.current || Date.now() < retryAfter) return;
        visionInitializedRef.current = true;
        setRealtimeFeedback((current) => ({
          ...current,
          analysisStatus: 'initializing',
          hint: 'Loading local browser visual models.',
        }));

        if (typeof Worker !== 'undefined' && !visionWorkerDisabledRef.current) {
          try {
            const worker = new Worker(new URL('../workers/liveVision.worker.ts', import.meta.url), { type: 'module' });
            visionWorkerRef.current = worker;
            worker.onmessage = (event: MessageEvent<LiveVisionWorkerMessage>) =>
              workerMessageHandlerRef.current(event.data);
            worker.onerror = (event) => {
              event.preventDefault();
              worker.terminate();
              if (visionWorkerRef.current === worker) visionWorkerRef.current = null;
              visionWorkerDisabledRef.current = true;
              visionReadyRef.current = false;
              visionInitializedRef.current = false;
              finishVisionRequest();
              setVisionUnavailable('Browser visual worker stopped unexpectedly; retrying model initialization.');
              retryAfter = Date.now() + 1000;
              scheduleNext(1000);
            };
            worker.postMessage({ type: 'initialize', config });
            visionWatchdogRef.current = window.setTimeout(() => {
              if (visionWorkerRef.current !== worker || visionReadyRef.current) return;
              worker.terminate();
              visionWorkerRef.current = null;
              visionWorkerDisabledRef.current = true;
              visionInitializedRef.current = false;
              setVisionUnavailable('Browser visual models did not initialize; retrying with local assets.');
              retryAfter = Date.now() + 2000;
              scheduleNext(2000);
            }, 30000);
            return;
          } catch (workerCreationError) {
            visionWorkerRef.current?.terminate();
            visionWorkerRef.current = null;
            visionWorkerDisabledRef.current = true;
            console.warn('Live Coach worker unavailable; using browser-main-thread inference.', workerCreationError);
          }
        }

        void import('../services/liveVision').then(async ({ createLiveVisionAnalyzer }) => {
          const runtime = await createLiveVisionAnalyzer(config);
          if (!active || !visionCaptureActiveRef.current) {
            runtime.analyzer.close();
            visionInitializedRef.current = false;
            return;
          }
          visionFallbackRef.current = runtime.analyzer;
          visionReadyRef.current = true;
          setRealtimeFeedback((current) => ({
            ...current,
            analysisStatus: 'initializing',
            hint: runtime.readiness.warning
              ? `Browser analysis is ready with a detector unavailable: ${runtime.readiness.warning}`
              : 'Browser visual models are ready; waiting for a valid camera frame.',
          }));
          scheduleNext(0);
        }).catch((error: unknown) => {
          visionInitializedRef.current = false;
          retryAfter = Date.now() + 3000;
          setVisionUnavailable(`Browser visual models could not load: ${error instanceof Error ? error.message : String(error)}`);
          scheduleNext(3000);
        });
      };
      const captureFrame = async () => {
        if (!active || !visionCaptureActiveRef.current) return;
        const video = videoRef.current;
        if (!video || !context || video.paused || video.ended || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
          scheduleNext(200);
          return;
        }
        if (!visionReadyRef.current) {
          initializeRuntime();
          scheduleNext(250);
          return;
        }
        if (visionInFlightRef.current) {
          scheduleNext(50);
          return;
        }

        let frame: ImageBitmap | null = null;
        try {
          const scale = Math.min(1, 480 / Math.max(video.videoWidth, video.videoHeight));
          canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
          canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
          context.drawImage(video, 0, 0, canvas.width, canvas.height);
          frame = await createImageBitmap(canvas);
          if (!active || !visionCaptureActiveRef.current) {
            frame.close();
            return;
          }

          const requestId = ++visionRequestIdRef.current;
          const timestamp = performance.now();
          visionInFlightRef.current = true;
          visionRequestSessionRef.current = sessionIdRef.current;
          let resolvePending!: () => void;
          pendingVisionInferenceRef.current = new Promise<void>((resolve) => {
            resolvePending = resolve;
          });
          resolvePendingVisionRef.current = resolvePending;
          const worker = visionWorkerRef.current;

          if (worker) {
            worker.postMessage({ type: 'frame', requestId, timestamp, frame }, [frame]);
            frame = null;
            visionWatchdogRef.current = window.setTimeout(() => {
              if (visionRequestIdRef.current !== requestId || !visionInFlightRef.current) return;
              worker.terminate();
              if (visionWorkerRef.current === worker) visionWorkerRef.current = null;
              visionReadyRef.current = false;
              visionInitializedRef.current = false;
              finishVisionRequest();
              setVisionUnavailable('Browser landmark inference stalled; the worker was restarted safely.');
              retryAfter = Date.now() + 1000;
              scheduleNext(1000);
            }, 5000);
            return;
          }

          const fallback = visionFallbackRef.current;
          if (!fallback) throw new Error('Browser landmark models are not initialized.');
          const startedAt = performance.now();
          const result = fallback.process(frame, timestamp);
          localInferenceMs = performance.now() - startedAt;
          frame.close();
          frame = null;
          finishVisionRequest();
          browserVisionHandlerRef.current(result);
          const targetPeriod = Math.max(100, Math.min(200, localInferenceMs * 1.5));
          scheduleNext(Math.max(0, targetPeriod - localInferenceMs));
        } catch (error) {
          frame?.close();
          finishVisionRequest();
          setVisionUnavailable(`Browser frame analysis failed: ${error instanceof Error ? error.message : String(error)}`);
          scheduleNext(500);
        }
      };

      initializeRuntime();
      scheduleNext(0);

      // Uploaded recordings are analyzed visually and do not request live microphone access.
      if (videoOnly || !micEnabled) {
        setMicActive(false);
        if (!micEnabled) setMicError(null);
        setMicLoading(false);
      } else if (!navigator.mediaDevices?.getUserMedia) {
        setMicActive(false);
        setMicLoading(false);
        setMicError('Microphone access is unavailable in this browser or page context.');
      } else {
        setMicLoading(true);
        let acquisition = microphoneRequestRef.current;
        if (!acquisition) {
          acquisition = {
            promise: navigator.mediaDevices.getUserMedia({ audio: true }),
            stream: null,
            leases: 0,
            settled: false,
          };
          microphoneRequestRef.current = acquisition;
          const pendingAcquisition = acquisition;
          pendingAcquisition.promise.then((stream) => {
            pendingAcquisition.stream = stream;
            pendingAcquisition.settled = true;
            if (pendingAcquisition.leases === 0) releaseMicrophoneAcquisition(pendingAcquisition, true);
          }, () => {
            pendingAcquisition.settled = true;
            if (pendingAcquisition.leases === 0 && microphoneRequestRef.current === pendingAcquisition) {
              microphoneRequestRef.current = null;
            }
          });
        }
        acquisition.leases += 1;
        localMicrophoneAcquisition = acquisition;
        acquisition.promise.then((stream) => {
        if (!audioActive || microphoneRequestRef.current !== acquisition || acquisition.leases === 0) return;
        audioStreamRef.current = stream;
        setMicLoading(false);
        setMicActive(true);
        setMicError(null);
        if (typeof MediaRecorder === 'undefined') {
          stream.getTracks().forEach((track) => track.stop());
          audioStreamRef.current = null;
          mediaRecorderRef.current = null;
          setMicActive(false);
          setMicLoading(false);
          setMicError('Audio recording is not supported by this browser.');
          return;
        }
        let mediaRecorder: MediaRecorder;
        try {
          mediaRecorder = new MediaRecorder(stream);
        } catch (recorderError: any) {
          stream.getTracks().forEach((track) => track.stop());
          audioStreamRef.current = null;
          mediaRecorderRef.current = null;
          setMicActive(false);
          setMicLoading(false);
          setMicError(recorderError?.message || 'The microphone could not start recording.');
          return;
        }
        mediaRecorderRef.current = mediaRecorder;

        try {
          const AudioContextCtor = window.AudioContext || (window as any).webkitAudioContext;
          if (AudioContextCtor) {
            const audioContext: AudioContext = new AudioContextCtor();
            const analyser = audioContext.createAnalyser();
            analyser.fftSize = 1024;
            audioContext.createMediaStreamSource(stream).connect(analyser);
            const waveform = new Float32Array(analyser.fftSize);
            audioContextRef.current = audioContext;
            audioRmsSamplesRef.current = [];
            audioRmsIntervalRef.current = window.setInterval(() => {
              analyser.getFloatTimeDomainData(waveform);
              let squared = 0;
              for (let i = 0; i < waveform.length; i += 1) squared += waveform[i] * waveform[i];
              audioRmsSamplesRef.current.push(Math.sqrt(squared / waveform.length));
            }, 50);
            if (audioContext.state === 'suspended') void audioContext.resume();
          }
        } catch (signalError) {
          console.warn('Microphone signal sampling unavailable:', signalError);
        }
        if (audioContextRef.current?.state === 'suspended') {
          void audioContextRef.current.resume().catch(() => undefined);
        }

        mediaRecorder.ondataavailable = async (e) => {
          try {
            if (e.data.size > 0 && socketRef.current && ['STREAMING', 'INTERRUPTED_Q&A'].includes(statusRef.current)) {
              const rmsSamples = audioRmsSamplesRef.current;
              audioRmsSamplesRef.current = [];
              // Read blob as base64 string
              const reader = new FileReader();
              reader.readAsDataURL(e.data);
              reader.onloadend = () => {
                const base64Audio = reader.result as string;
                if (!socketRef.current || !['STREAMING', 'INTERRUPTED_Q&A'].includes(statusRef.current)) return;
                socketRef.current.emit('audio_chunk', {
                  session_id: sessionId,
                  audio: base64Audio,
                  transcript_snippet: '', // Voice STT can optionally be generated on client
                  rms_samples: rmsSamples,
                  rms_sample_period_ms: 50,
                });
              };
            }
          } catch (audioErr) {
            console.warn('Audio chunk processing warning:', audioErr);
          }
        };

        // Record in 3-second slices natively
        try {
          mediaRecorder.start(3000);
        mediaRecorder.onerror = () => {
          if (audioRmsIntervalRef.current) clearInterval(audioRmsIntervalRef.current);
          audioRmsIntervalRef.current = null;
          if (audioContextRef.current) {
            void audioContextRef.current.close().catch(() => undefined);
            audioContextRef.current = null;
          }
          stream.getTracks().forEach((track) => track.stop());
          if (audioStreamRef.current === stream) audioStreamRef.current = null;
          if (mediaRecorderRef.current === mediaRecorder) mediaRecorderRef.current = null;
            setMicError('Microphone recording stopped unexpectedly.');
            setMicActive(false);
          setMicLoading(false);
          };
        } catch (recorderError: any) {
          stream.getTracks().forEach((track) => track.stop());
          audioStreamRef.current = null;
          mediaRecorderRef.current = null;
          setMicActive(false);
          setMicError(recorderError?.message || 'Could not start microphone recording.');
          setMicLoading(false);
        }
      }).catch((err: any) => {
        // ISSUE-09: Gracefully handle rejected microphone permissions
        // Do NOT terminate session — visual tracking (Eye contact, posture, confidence) continues!
        console.warn('Microphone access denied or unavailable:', err);
        setMicActive(false);
        setMicError(err?.message || 'Microphone access was denied or is unavailable.');
        setMicActive(false);
        setMicLoading(false);
      }).finally(() => {
        if (acquisition.settled && acquisition.leases === 0 && microphoneRequestRef.current === acquisition) {
          microphoneRequestRef.current = null;
        }
      });
      }
    } else {
      stopMediaStreaming();
    }

    return () => {
      audioActive = false;
      visionCaptureActiveRef.current = false;
      if (localMicrophoneAcquisition) releaseMicrophoneAcquisition(localMicrophoneAcquisition);
      if (videoIntervalRef.current) {
        clearTimeout(videoIntervalRef.current);
        videoIntervalRef.current = null;
      }
      scheduleVisionFrameRef.current = () => undefined;
      if (audioRmsIntervalRef.current) {
        clearInterval(audioRmsIntervalRef.current);
        audioRmsIntervalRef.current = null;
      }
      if (audioContextRef.current) {
        void audioContextRef.current.close().catch(() => undefined);
        audioContextRef.current = null;
      }
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.ondataavailable = null;
        try { mediaRecorderRef.current.stop(); } catch { /* The stream tracks are stopped during cleanup. */ }
      }
      mediaRecorderRef.current = null;
    };
  }, [status === 'STREAMING' || status === 'INTERRUPTED_Q&A', sessionId, videoRef, videoOnly, micEnabled, micRetryKey]);

  useEffect(() => {
    if (status !== 'STREAMING' && status !== 'INTERRUPTED_Q&A') return;
    const freshnessTimer = window.setInterval(() => {
      const now = Date.now();
      setRealtimeFeedback((current) => {
        const lastActivityAt = current.lastFeedbackAt ?? visualAnalysisStartedAtRef.current;
        if (
          current.analysisStatus === 'stale'
          || (current.analysisStatus === 'server_error' && (current.measurementsStale || current.lastFeedbackAt === null))
          || lastActivityAt === null
          || now - lastActivityAt < 5000
        ) {
          return current;
        }
        const metricStale = staleMetricFlags(current);
        const hasMeasurements = current.eyeContact !== null
          || current.posture !== null
          || current.headMovement !== null
          || current.confidence !== null
          || current.facialBlendshapes !== null;
        return {
          ...current,
          analysisStatus: current.analysisStatus === 'server_error'
            ? 'server_error'
            : hasMeasurements ? 'stale' : 'server_error',
          metricStale,
          measurementsStale: Object.values(metricStale).some(Boolean),
          hint: hasMeasurements
            ? current.analysisStatus === 'server_error'
              ? current.hint
              : 'No visual feedback for 5 seconds; displaying the last valid measurements as stale.'
            : 'Visual analysis has not returned measurements after 5 seconds. Check the camera and server connection.',
        };
      });
    }, 1000);
    return () => window.clearInterval(freshnessTimer);
  }, [status, sessionId]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      clearSessionStartTimer();
      pendingStartRef.current = null;
      stopMediaStreaming();
      if (visionWatchdogRef.current) {
        clearTimeout(visionWatchdogRef.current);
        visionWatchdogRef.current = null;
      }
      visionWorkerRef.current?.terminate();
      visionWorkerRef.current = null;
      visionFallbackRef.current?.close();
      visionFallbackRef.current = null;
      visionReadyRef.current = false;
      visionInitializedRef.current = false;
      finishVisionRequest();
      if (socketRef.current) {
        if (sessionIdRef.current) {
          socketRef.current.emit('stop_session', { session_id: sessionIdRef.current });
        }
        socketRef.current.disconnect();
        socketRef.current = null;
      }
    };
  }, []);

  return {
    status,
    sessionId,
    connectionStatus,
    connectionError,
    retryConnection,
    currentQuestion,
    realtimeFeedback,
    micActive,
    micEnabled,
    micLoading,
    micError,
    toggleMicrophone,
    retryMicrophone,
    hasHistory,
    historySummary,
    finalReport,
    error,
    sttAvailable,
    clearVisualFeedback,
    startSession,
    sendAnswer,
    stopSession,
  };
};

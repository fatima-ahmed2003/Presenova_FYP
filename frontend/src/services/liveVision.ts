import {
  FaceLandmarker,
  FilesetResolver,
  PoseLandmarker,
  type FaceLandmarkerResult,
  type NormalizedLandmark,
  type PoseLandmarkerResult,
} from '@mediapipe/tasks-vision';

export interface LiveVisionConfig {
  wasmBasePath: string;
  faceModelPath: string;
  poseModelPath: string;
}

export interface LiveVisionReadiness {
  faceLandmarker: boolean;
  poseLandmarker: boolean;
  warning: string | null;
}

export interface LiveVisionMetrics {
  face_detected: boolean;
  eye_contact: number | null;
  posture: number | null;
  head_movement: number | null;
  confidence: number | null;
  facial_blendshapes: Record<string, number> | null;
  metric_confidence: {
    eye_contact: number | null;
    posture: number | null;
    head_movement: number | null;
  };
  gaze_calibration_status: 'calibrating' | 'calibrated' | 'unavailable';
  analysis_status:
    | 'ready'
    | 'face_not_detected'
    | 'upper_body_not_visible'
    | 'tracking_insufficient'
    | 'landmarks_unavailable';
  hint: string;
}

type Point = { x: number; y: number };
type TrackingSample = { timestamp: number; detector: 'face' | 'pose'; vector: number[] };

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const isFinitePoint = (point: NormalizedLandmark | undefined): point is NormalizedLandmark =>
  !!point && Number.isFinite(point.x) && Number.isFinite(point.y);

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

const getPoint = (landmarks: NormalizedLandmark[], index: number): Point | null => {
  const point = landmarks[index];
  return isFinitePoint(point) ? { x: point.x, y: point.y } : null;
};

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

const confidenceOf = (landmark: NormalizedLandmark | undefined) => {
  if (!landmark || !Number.isFinite(landmark.visibility)) return 0;
  const presence = Number.isFinite(landmark.presence) ? landmark.presence! : landmark.visibility;
  return clamp(Math.min(landmark.visibility, presence), 0, 1);
};

const gazeRatios = (landmarks: NormalizedLandmark[]) => {
  if (landmarks.length < 478) return null;
  const required = [33, 133, 362, 263, 159, 145, 386, 374, 468, 473];
  if (required.some((index) => !isFinitePoint(landmarks[index]))) return null;

  const eyeRatio = (outerIndex: number, innerIndex: number, irisStart: number) => {
    const outer = landmarks[outerIndex];
    const inner = landmarks[innerIndex];
    const irisPoints = landmarks.slice(irisStart, irisStart + 5);
    if (irisPoints.length !== 5 || irisPoints.some((point) => !isFinitePoint(point))) return null;
    const irisX = irisPoints.reduce((total, point) => total + point.x, 0) / irisPoints.length;
    const left = Math.min(outer.x, inner.x);
    const width = Math.abs(inner.x - outer.x);
    return width > 1e-4 ? (irisX - left) / width : null;
  };

  const left = eyeRatio(33, 133, 468);
  const right = eyeRatio(362, 263, 473);
  if (left === null || right === null || !Number.isFinite(left) || !Number.isFinite(right)) return null;
  if ([left, right].some((ratio) => ratio < -0.15 || ratio > 1.15)) return null;
  return (left + right) / 2;
};

const scorePosture = (landmarks: NormalizedLandmark[], width: number, height: number) => {
  const required = [0, 11, 12, 23, 24];
  if (required.some((index) => !landmarks[index] || confidenceOf(landmarks[index]) < 0.45)) return null;
  const [nose, leftShoulder, rightShoulder, leftHip, rightHip] = required.map((index) => landmarks[index]);
  if (required.some((index) => !isFinitePoint(landmarks[index]))) return null;

  const shoulderSpan = Math.hypot((rightShoulder.x - leftShoulder.x) * width, (rightShoulder.y - leftShoulder.y) * height);
  if (shoulderSpan < 1) return null;
  const shoulderCenterX = (leftShoulder.x + rightShoulder.x) / 2;
  const shoulderCenterY = (leftShoulder.y + rightShoulder.y) / 2;
  const hipCenterY = (leftHip.y + rightHip.y) / 2;
  if (Math.abs(hipCenterY - shoulderCenterY) * height < 1) return null;
  const shoulderTilt = Math.abs((rightShoulder.y - leftShoulder.y) * height) / shoulderSpan;
  const headOffset = Math.abs(nose.x - shoulderCenterX) * width / shoulderSpan;
  const penalty = Math.min(45, shoulderTilt * 100) + Math.min(55, headOffset * 100);
  const visibility = required.reduce((total, index) => total + confidenceOf(landmarks[index]), 0) / required.length;
  return { score: clamp(100 - penalty, 0, 100), confidence: visibility * 100 };
};

const headPose = (faceResult: FaceLandmarkerResult, face: NormalizedLandmark[]) => {
  const matrix = faceResult.facialTransformationMatrixes?.[0]?.data;
  if (matrix && matrix.length >= 16) {
    const m = matrix;
    const sy = Math.sqrt(m[0] ** 2 + m[4] ** 2);
    const yaw = Math.atan2(-m[8], sy) * 180 / Math.PI;
    const pitch = sy < 1e-6
      ? Math.atan2(-m[9], m[5]) * 180 / Math.PI
      : Math.atan2(m[9], m[10]) * 180 / Math.PI;
    if (Number.isFinite(yaw) && Number.isFinite(pitch)) return [yaw, pitch] as const;
  }

  const nose = getPoint(face, 1);
  const leftEye = getPoint(face, 33);
  const rightEye = getPoint(face, 263);
  if (!nose || !leftEye || !rightEye) return null;
  const eyeCenter = { x: (leftEye.x + rightEye.x) / 2, y: (leftEye.y + rightEye.y) / 2 };
  const eyeSpan = distance(leftEye, rightEye);
  if (eyeSpan < 1e-4) return null;
  return [((nose.x - eyeCenter.x) / eyeSpan) * 45, ((nose.y - eyeCenter.y) / eyeSpan) * 45] as const;
};

export class LiveVisionAnalyzer {
  private lastTimestamp = 0;
  private calibrationStartedAt: number | null = null;
  private gazeSamples: number[] = [];
  private gazeBaseline: number | null = null;
  private headSamples: Array<{ time: number; yaw: number; pitch: number }> = [];
  private previousTracking: TrackingSample | null = null;

  constructor(
    private readonly faceLandmarker: FaceLandmarker | null,
    private readonly poseLandmarker: PoseLandmarker | null,
  ) {}

  reset() {
    this.lastTimestamp = 0;
    this.calibrationStartedAt = null;
    this.gazeSamples = [];
    this.gazeBaseline = null;
    this.headSamples = [];
    this.previousTracking = null;
  }

  close() {
    this.faceLandmarker?.close();
    this.poseLandmarker?.close();
  }

  process(frame: ImageBitmap, sourceTimestamp: number): LiveVisionMetrics {
    const timestamp = Math.max(sourceTimestamp, this.lastTimestamp + 1);
    this.lastTimestamp = timestamp;

    let faceResult: FaceLandmarkerResult | null = null;
    let poseResult: PoseLandmarkerResult | null = null;
    let faceError = false;
    let poseError = false;
    if (this.faceLandmarker) {
      try {
        faceResult = this.faceLandmarker.detectForVideo(frame, timestamp);
      } catch {
        faceError = true;
      }
    }
    if (this.poseLandmarker) {
      try {
        poseResult = this.poseLandmarker.detectForVideo(frame, timestamp);
      } catch {
        poseError = true;
      }
    }

    const face = faceResult?.faceLandmarks?.[0] || [];
    const pose = poseResult?.landmarks?.[0] || [];
    const faceDetected = face.length >= 468 && face.filter(isFinitePoint).length >= 400;
    const posture = scorePosture(pose, frame.width, frame.height);
    const blendshapes = faceDetected && faceResult?.faceBlendshapes?.[0]?.categories
      ? Object.fromEntries(
        faceResult.faceBlendshapes[0].categories
          .filter((category) => category.categoryName && Number.isFinite(category.score))
          .map((category) => [category.categoryName, clamp(category.score, 0, 1)]),
      )
      : null;

    const gazeRatio = faceDetected ? gazeRatios(face) : null;
    const now = timestamp;
    let gazeCalibrationStatus: LiveVisionMetrics['gaze_calibration_status'] = 'unavailable';
    let eyeContact: number | null = null;
    if (gazeRatio !== null) {
      if (this.calibrationStartedAt === null) this.calibrationStartedAt = now;
      if (this.gazeBaseline === null) {
        this.gazeSamples.push(gazeRatio);
        if (now - this.calibrationStartedAt >= 1200 && this.gazeSamples.length >= 5) {
          this.gazeBaseline = median(this.gazeSamples);
        }
      }
      if (this.gazeBaseline === null) {
        gazeCalibrationStatus = 'calibrating';
      } else {
        gazeCalibrationStatus = 'calibrated';
        const awayNames = [
          'eyeLookInLeft', 'eyeLookOutLeft', 'eyeLookUpLeft', 'eyeLookDownLeft',
          'eyeLookInRight', 'eyeLookOutRight', 'eyeLookUpRight', 'eyeLookDownRight',
        ];
        const away = awayNames.reduce((sum, name) => sum + (blendshapes?.[name] || 0), 0) / 2;
        const irisScore = 100 - Math.min(100, Math.abs(gazeRatio - this.gazeBaseline) * 240);
        eyeContact = clamp(0.7 * irisScore + 0.3 * (100 - 100 * away), 0, 100);
      }
    } else if (faceDetected) {
      gazeCalibrationStatus = this.gazeBaseline === null ? 'calibrating' : 'unavailable';
    }

    let headMovement: number | null = null;
    if (faceDetected && faceResult) {
      const pose = headPose(faceResult, face);
      if (pose) {
        this.headSamples.push({ time: now, yaw: pose[0], pitch: pose[1] });
        this.headSamples = this.headSamples.filter((sample) => now - sample.time <= 3000);
        const span = this.headSamples.length
          ? this.headSamples[this.headSamples.length - 1].time - this.headSamples[0].time
          : 0;
        if (this.headSamples.length >= 4 && span >= 600) {
          const yawMean = this.headSamples.reduce((sum, sample) => sum + sample.yaw, 0) / this.headSamples.length;
          const pitchMean = this.headSamples.reduce((sum, sample) => sum + sample.pitch, 0) / this.headSamples.length;
          const yawVariance = this.headSamples.reduce((sum, sample) => sum + (sample.yaw - yawMean) ** 2, 0) / this.headSamples.length;
          const pitchVariance = this.headSamples.reduce((sum, sample) => sum + (sample.pitch - pitchMean) ** 2, 0) / this.headSamples.length;
          headMovement = clamp(100 - Math.min(100, Math.hypot(Math.sqrt(yawVariance), Math.sqrt(pitchVariance)) * 3), 0, 100);
        }
      }
    } else {
      this.headSamples = [];
    }

    const faceCoverage = faceDetected
      ? face.filter(isFinitePoint).length / face.length * 100
      : null;
    const poseTracking = pose.length
      ? [0, 11, 12, 23, 24].reduce((sum, index) => sum + confidenceOf(pose[index]), 0) / 5 * 100
      : null;
    const faceAnchors = [1, 33, 133, 263, 362, 10, 152].map((index) => getPoint(face, index));
    const poseAnchors = [0, 11, 12, 23, 24].map((index) => getPoint(pose, index));
    const hasFaceAnchors = faceDetected && faceAnchors.every((point) => point !== null);
    const hasPoseAnchors = poseTracking !== null
      && poseAnchors.every((point) => point !== null)
      && [0, 11, 12, 23, 24].every((index) => confidenceOf(pose[index]) >= 0.4);
    const trackingDetector = hasFaceAnchors ? 'face' : hasPoseAnchors ? 'pose' : null;
    const anchors = trackingDetector === 'face' ? faceAnchors : trackingDetector === 'pose' ? poseAnchors : [];
    let continuity: number | null = null;
    let currentVector: number[] = [];
    if (trackingDetector && anchors.length && anchors.every((point): point is Point => !!point)) {
      const center = trackingDetector === 'face'
        ? { x: (anchors[1].x + anchors[3].x) / 2, y: (anchors[1].y + anchors[3].y) / 2 }
        : { x: (anchors[1].x + anchors[2].x) / 2, y: (anchors[1].y + anchors[2].y) / 2 };
      const scale = trackingDetector === 'face'
        ? distance(anchors[1], anchors[3])
        : distance(anchors[1], anchors[2]);
      if (scale > 1e-4) currentVector = anchors.flatMap((point) => [(point.x - center.x) / scale, (point.y - center.y) / scale]);
      const previous = this.previousTracking;
      if (previous && previous.detector === trackingDetector && previous.vector.length === currentVector.length) {
        const elapsedSeconds = Math.max(0.05, (now - previous.timestamp) / 1000);
        const meanDelta = currentVector.reduce((sum, value, index) => sum + Math.abs(value - previous.vector[index]), 0) / currentVector.length;
        continuity = 100 * Math.exp(-(meanDelta / elapsedSeconds) * 0.15);
      }
      this.previousTracking = { timestamp: now, detector: trackingDetector, vector: currentVector };
    } else {
      this.previousTracking = null;
    }
    const coverage = faceCoverage !== null && poseTracking !== null
      ? faceCoverage * 0.65 + poseTracking * 0.35
      : faceCoverage ?? poseTracking;
    const confidence = coverage !== null && continuity !== null
      ? clamp(coverage * 0.65 + continuity * 0.35, 0, 100)
      : null;

    const anyLandmarks = faceDetected || posture !== null;
    const detectorUnavailable = (faceError && !faceDetected) || (poseError && posture === null);
    const status: LiveVisionMetrics['analysis_status'] = detectorUnavailable
      ? 'landmarks_unavailable'
      : !anyLandmarks
        ? 'face_not_detected'
        : !faceDetected
          ? 'face_not_detected'
          : posture === null
            ? 'upper_body_not_visible'
            : eyeContact === null || headMovement === null || confidence === null
              ? 'tracking_insufficient'
              : 'ready';
    let hint: string;
    if (faceError && poseError) {
      hint = 'Browser landmark inference failed; check model assets and browser support.';
    } else if (faceError && posture !== null) {
      hint = 'Face landmark inference failed; upper-body posture remains measured.';
    } else if (faceError) {
      hint = 'Face landmark inference failed; posture detection remains available when visible.';
    } else if (poseError && faceDetected) {
      hint = 'Pose landmark inference failed; face-based measurements remain active.';
    } else if (poseError) {
      hint = 'Pose landmark inference failed; face-based measurements remain available.';
    } else if (!faceDetected && posture !== null) {
      hint = 'Face not detected; upper-body posture is measured independently.';
    } else if (!faceDetected) {
      hint = 'Face not detected; adjust lighting and keep your face in view.';
    } else if (posture === null) {
      hint = 'Face detected; move back so shoulders and hips are visible for posture.';
    } else if (gazeCalibrationStatus === 'calibrating') {
      hint = 'Look toward the camera lens while gaze calibrates.';
    } else if (headMovement === null || confidence === null) {
      hint = 'Landmarks detected; collecting consecutive frames for tracking and steadiness.';
    } else {
      hint = 'Browser visual analysis is active.';
    }

    return {
      face_detected: faceDetected,
      eye_contact: eyeContact,
      posture: posture?.score ?? null,
      head_movement: headMovement,
      confidence,
      facial_blendshapes: blendshapes && Object.keys(blendshapes).length ? blendshapes : null,
      metric_confidence: {
        eye_contact: eyeContact === null ? null : faceCoverage,
        posture: posture?.confidence ?? null,
        head_movement: headMovement === null ? null : Math.min(95, this.headSamples.length / 8 * 95),
      },
      gaze_calibration_status: gazeCalibrationStatus,
      analysis_status: status,
      hint,
    };
  }
}

export async function createLiveVisionAnalyzer(config: LiveVisionConfig) {
  const fileset = await FilesetResolver.forVisionTasks(config.wasmBasePath);
  let faceLandmarker: FaceLandmarker | null = null;
  let poseLandmarker: PoseLandmarker | null = null;
  const errors: string[] = [];

  try {
    faceLandmarker = await FaceLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: config.faceModelPath },
      runningMode: 'VIDEO',
      numFaces: 1,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true,
      minFaceDetectionConfidence: 0.4,
      minFacePresenceConfidence: 0.4,
      minTrackingConfidence: 0.4,
    });
  } catch (error) {
    errors.push(`FaceLandmarker: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    poseLandmarker = await PoseLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: config.poseModelPath },
      runningMode: 'VIDEO',
      numPoses: 1,
      minPoseDetectionConfidence: 0.4,
      minPosePresenceConfidence: 0.4,
      minTrackingConfidence: 0.4,
    });
  } catch (error) {
    errors.push(`PoseLandmarker: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!faceLandmarker && !poseLandmarker) {
    throw new Error(errors.join('; ') || 'No browser landmark detector initialized.');
  }

  return {
    analyzer: new LiveVisionAnalyzer(faceLandmarker, poseLandmarker),
    readiness: {
      faceLandmarker: !!faceLandmarker,
      poseLandmarker: !!poseLandmarker,
      warning: errors.length ? errors.join('; ') : null,
    } satisfies LiveVisionReadiness,
  };
}

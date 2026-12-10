import { createLiveVisionAnalyzer, type LiveVisionConfig, type LiveVisionAnalyzer, type LiveVisionReadiness } from '../services/liveVision';

type WorkerRequest =
  | { type: 'initialize'; config: LiveVisionConfig }
  | { type: 'frame'; requestId: number; timestamp: number; frame: ImageBitmap }
  | { type: 'reset' };

type WorkerResponse =
  | { type: 'ready'; readiness: LiveVisionReadiness }
  | { type: 'result'; requestId: number; inferenceMs: number; result: ReturnType<LiveVisionAnalyzer['process']> }
  | { type: 'error'; requestId?: number; message: string };

type WorkerScope = {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: WorkerResponse): void;
};

const workerScope = globalThis as unknown as WorkerScope;
let analyzer: LiveVisionAnalyzer | null = null;
let initialization: Promise<void> | null = null;

workerScope.onmessage = async (event) => {
  const message = event.data;
  if (message.type === 'initialize') {
    if (initialization) return;
    initialization = createLiveVisionAnalyzer(message.config).then(({ analyzer: created, readiness }) => {
      analyzer = created;
      workerScope.postMessage({ type: 'ready', readiness });
    }).catch((error: unknown) => {
      initialization = null;
      workerScope.postMessage({
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
    });
    await initialization;
    return;
  }

  if (message.type === 'reset') {
    analyzer?.reset();
    return;
  }

  if (message.type === 'frame') {
    try {
      if (!analyzer) throw new Error('Browser landmark models are not initialized.');
      const startedAt = performance.now();
      const result = analyzer.process(message.frame, message.timestamp);
      workerScope.postMessage({
        type: 'result',
        requestId: message.requestId,
        inferenceMs: performance.now() - startedAt,
        result,
      });
    } catch (error) {
      workerScope.postMessage({
        type: 'error',
        requestId: message.requestId,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      message.frame.close();
    }
  }
};

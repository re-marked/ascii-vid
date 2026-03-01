import { parentPort } from 'node:worker_threads';
import { convertFrame, type ConvertOptions } from './converter.js';

export interface WorkerInitMessage {
  type: 'init';
  options: ConvertOptions;
}

export interface WorkerFrameMessage {
  type: 'convert';
  frameIndex: number;
  rgbBuffer: Buffer;
}

export type WorkerMessage = WorkerInitMessage | WorkerFrameMessage;

export interface WorkerResult {
  type: 'result';
  frameIndex: number;
  frameData: Buffer;
}

if (parentPort) {
  let options: ConvertOptions | null = null;

  parentPort.on('message', (msg: WorkerMessage) => {
    if (msg.type === 'init') {
      options = msg.options;
      return;
    }

    if (msg.type === 'convert') {
      if (!options) {
        throw new Error('Worker received frame before init');
      }

      // After transfer, the ArrayBuffer belongs to this worker — no copy needed
      const frameData = convertFrame(msg.rgbBuffer, options);
      parentPort!.postMessage(
        {
          type: 'result',
          frameIndex: msg.frameIndex,
          frameData,
        } satisfies WorkerResult,
        [frameData.buffer as ArrayBuffer],
      );
    }
  });
}

export {
  DEMO_CHUNK_COUNT,
  DEMO_CHUNK_SIZE,
  DEMO_MODEL_ID,
  DEMO_MODEL_VERSION,
  DEMO_TOTAL_BYTES,
  buildDeterministicMicroModelBytes,
  buildDeterministicMicroModelManifest,
  runLocalMicroInference,
  sliceMicroModelChunk,
  type MicroInferenceResult,
} from "./micro-model.js";
export { createDemoHttpServer, type DemoHttpServer } from "./server.js";

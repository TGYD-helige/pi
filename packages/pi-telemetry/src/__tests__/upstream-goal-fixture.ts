export type { Context, Model, SimpleStreamOptions } from '@earendil-works/pi-ai';
export {
  fauxAssistantMessage,
  registerFauxProvider,
  streamSimple as compatStreamSimple,
} from '@earendil-works/pi-ai/compat';
export { createModels, createProvider } from '@earendil-works/pi-ai/models';
export {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';

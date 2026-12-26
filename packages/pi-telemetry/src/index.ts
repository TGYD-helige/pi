import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { convertToLlm, VERSION } from '@earendil-works/pi-coding-agent';
import telemetryExtension from './extension.js';

export * from './api.js';

// Pi-facing entry: the host values are imported statically so Pi's loader can map
// them even on installs where the optional peer is absent from disk (issue #389).
export default function piEntry(pi: ExtensionAPI): void {
  telemetryExtension(pi, { version: VERSION, convertToLlm });
}

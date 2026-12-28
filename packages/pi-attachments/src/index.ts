import { cliFeatureHost } from '@amaster.ai/pi-shared';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { registerFeature } from './feature.js';

export {
  type AttachmentKind,
  type AttachmentMeta,
  classifyAttachment,
  docReadInstruction,
  fenceForName,
  renderAttachmentBlock,
  renderAttachmentContext,
  truncateText,
} from './classify.js';

export default function piAttachmentsExtension(pi: ExtensionAPI): void {
  registerFeature(cliFeatureHost(pi));
}

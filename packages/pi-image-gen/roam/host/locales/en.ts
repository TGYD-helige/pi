const createDraft = (stem: string) =>
  `Use image_generate with outputDir=".pi/images" and filename="${stem}". Image brief: `;
export const en = {
  note: 'Use the generation provider on the session machine. Charges may apply.',
  hidden: 'Generation is disabled here.',
  settings: 'List models and reload settings',
  generate: 'Generate images',
  title: 'Image Studio',
  preview: 'Image preview',
  refreshStudio: 'Refresh Image Studio and try again.',
  importUnknown: 'Refresh to check whether the import completed.',
  operationFailed: 'Check working folder permissions and refresh the images.',
  needFolder: 'Open Image Studio in a project or session with a working folder.',
  loading: 'Loading Image Studio…',
  unavailable: 'Check owner access and folder permissions to open Image Studio.',
  createDraft: createDraft,
  referenceDraft: (action: string, path: string, stem: string, digest: string) => {
    if (action === 'video')
      return `Check first-frame support with video_capabilities. Confirm duration and cost before calling video_generate with firstFrame=${path} and firstFrameSha256="${digest}". If verification fails, reselect the image. Shot brief: `;
    return action === 'edit'
      ? `Use image=[${path}] and imageSha256="${digest}". If verification fails, reselect the image. ${createDraft(stem)}`
      : `【Reference image ${path}】 `;
  },
};

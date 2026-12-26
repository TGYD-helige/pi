/** Capabilities requested by a package. Omitted capabilities are off. */
export interface RoamProfile {
  images?: boolean;
  /** true for lifecycle access, or the only tool that needs a model catalog. */
  models?: true | string;
  producers?: string[];
  selectModel?: boolean;
  sessionWorker?: boolean;
  background?: true | 'submit';
  approval?: true | string;
  authorize?: boolean;
  skills?: boolean;
  history?: 'text' | 'turns' | 'all';
  continuation?: boolean;
  compaction?: boolean;
  persist?: boolean;
  trackWrites?: string[];
  sessionFiles?: boolean;
  archive?: string;
  external?: string[];
  observe?: string;
}

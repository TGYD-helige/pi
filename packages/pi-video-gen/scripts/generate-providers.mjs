import { generateProviders } from '../../../.github/scripts/generate-providers.mjs';

generateProviders(new URL('../src/providers/', import.meta.url));

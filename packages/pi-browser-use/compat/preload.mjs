import Module from 'node:module';
import { load } from './loader.mjs';

// Limit the compatibility hook to the MCP child. Node 20 only has asynchronous hooks.
if (Module.registerHooks) Module.registerHooks({ load });
else Module.register('./loader.mjs', import.meta.url);

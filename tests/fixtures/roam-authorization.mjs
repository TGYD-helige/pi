export const authorizationPlugins = {
  'pi-task-scheduler': ['pi-security', 'pi-memory', 'pi-task-scheduler'],
  'pi-memory': ['pi-memory'],
  'pi-security': ['pi-security', 'pi-memory-mem0'],
  'pi-memory-mem0': ['pi-security', 'pi-memory-mem0'],
};

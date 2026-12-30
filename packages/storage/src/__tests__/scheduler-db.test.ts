import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  history: vi.fn(),
  running: vi.fn(),
}));

vi.mock('@prisma/client', () => ({
  Prisma: {},
  PrismaClient: class {
    piAgentTaskRun = { findMany: mocks.history, findFirst: mocks.running };
    piAgentScheduledTask = {
      findMany: mocks.findMany,
    };
  },
}));

vi.mock('@amaster.ai/pi-task-scheduler', () => ({
  normalizeScheduledTask: (task: unknown) => task,
}));

const { DbScheduledTaskStore } = await import('../scheduler-db.js');

describe('DbScheduledTaskStore', () => {
  beforeEach(() => {
    mocks.findMany.mockReset().mockResolvedValue([]);
  });

  it('keeps the active run when pause and resume fill the history window', async () => {
    const store = new DbScheduledTaskStore('file:test.db');
    mocks.findMany.mockResolvedValue([{ id: 'task', lastStatus: 'running' }]);
    const recent = Array.from({ length: 25 }, (_, n) => ({
      id: String(25 - n),
      status: n % 2 ? 'paused' : 'resumed',
      createdAt: new Date(25 - n),
    }));
    mocks.history.mockResolvedValue(recent);
    mocks.running.mockResolvedValue({ id: 'active', status: 'running', createdAt: new Date(0) });
    const [task] = await store.list();
    expect(task?.runHistory?.map((entry) => entry.id)).toEqual([
      'active',
      ...Array.from({ length: 24 }, (_, n) => String(n + 2)),
    ]);
    expect(mocks.running).toHaveBeenCalledWith({
      where: { taskId: 'task', status: 'running' },
      orderBy: { createdAt: 'desc' },
    });
  });

  it('includes the owning session in list predicates', async () => {
    const store = new DbScheduledTaskStore('file:test.db');

    await store.list({ tenantId: 'tenant-a', userId: 'user-a', sessionId: 'session-a' });

    expect(mocks.findMany).toHaveBeenCalledWith({
      where: {
        deletedAt: null,
        tenantId: 'tenant-a',
        userId: 'user-a',
        sessionId: 'session-a',
      },
      orderBy: { updatedAt: 'desc' },
    });
  });
});

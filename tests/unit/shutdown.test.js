import { EventEmitter } from 'node:events';
import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import { startServer, registerShutdownHandlers } from '../../src/server.js';
import { createLogger } from '../../src/utils/logger.js';

describe('Server startup and graceful shutdown (offline)', () => {
  const silentLogger = createLogger({ level: 'silent' });

  function createFakeDb(overrides = {}) {
    return {
      connect: vi.fn().mockResolvedValue({}),
      verifyConnection: vi.fn().mockResolvedValue(true),
      isConnected: vi.fn().mockReturnValue(true),
      close: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    };
  }

  it('connects to DB, starts HTTP server on an ephemeral port, serves /health, and shuts down gracefully', async () => {
    const db = createFakeDb();
    const config = {
      nodeEnv: 'test',
      host: '127.0.0.1',
      port: 0,
      jsonBodyLimit: '1mb',
      shutdownTimeoutMs: 2000,
    };

    const runtime = await startServer({ config, logger: silentLogger, db });

    try {
      expect(db.connect).toHaveBeenCalledTimes(1);
      expect(runtime.port).toBeGreaterThan(0);
      expect(runtime.server.listening).toBe(true);

      const res = await request(runtime.server).get('/health');
      expect(res.status).toBe(200);
      expect(res.text).toBe('{"status":"ok"}');
    } finally {
      await runtime.shutdown('test-complete');
    }

    expect(runtime.server.listening).toBe(false);
    expect(db.close).toHaveBeenCalledTimes(1);
  });

  it('makes concurrent shutdown() calls idempotent', async () => {
    const db = createFakeDb();
    const config = {
      nodeEnv: 'test',
      host: '127.0.0.1',
      port: 0,
      jsonBodyLimit: '1mb',
      shutdownTimeoutMs: 2000,
    };

    const runtime = await startServer({ config, logger: silentLogger, db });

    await Promise.all([runtime.shutdown('SIGINT'), runtime.shutdown('SIGTERM')]);

    expect(runtime.server.listening).toBe(false);
    expect(db.close).toHaveBeenCalledTimes(1);
  });

  it('does not bind the HTTP server if DB startup verification fails', async () => {
    const db = createFakeDb({
      connect: vi.fn().mockRejectedValue(new Error('Connection refused')),
    });
    const config = {
      nodeEnv: 'test',
      host: '127.0.0.1',
      port: 0,
      jsonBodyLimit: '1mb',
      shutdownTimeoutMs: 2000,
    };

    await expect(startServer({ config, logger: silentLogger, db })).rejects.toThrow(
      'Connection refused'
    );
  });

  it('invokes graceful shutdown and exits 0 on SIGTERM', async () => {
    const fakeProcess = new EventEmitter();
    const shutdown = vi.fn().mockResolvedValue(undefined);
    const exit = vi.fn();

    const unregister = registerShutdownHandlers({
      shutdown,
      logger: silentLogger,
      proc: fakeProcess,
      exit,
    });

    fakeProcess.emit('SIGTERM');

    // Allow microtask queue to flush async signal handler
    await new Promise((resolve) => setImmediate(resolve));

    expect(shutdown).toHaveBeenCalledWith('SIGTERM');
    expect(exit).toHaveBeenCalledWith(0);

    unregister();
  });

  it('exits with code 1 if graceful shutdown throws an error', async () => {
    const fakeProcess = new EventEmitter();
    const shutdown = vi.fn().mockRejectedValue(new Error('DB close failed'));
    const exit = vi.fn();

    const unregister = registerShutdownHandlers({
      shutdown,
      logger: silentLogger,
      proc: fakeProcess,
      exit,
    });

    fakeProcess.emit('SIGINT');
    await new Promise((resolve) => setImmediate(resolve));

    expect(shutdown).toHaveBeenCalledWith('SIGINT');
    expect(exit).toHaveBeenCalledWith(1);

    unregister();
  });
});

import { EventEmitter } from 'node:events';
import { Agent } from 'node:https';
import { expect, jest, test } from '@jest/globals';

type ConnectingAgent = { createConnection(options: object, cb: () => void): unknown };

const socket = Object.assign(new EventEmitter(), {
  destroyed: false,
  alpnProtocol: 'http/1.1',
  setTimeout: () => {},
  setKeepAlive: () => {},
  destroy: () => {},
});
jest.unstable_mockModule('node:tls', () => ({
  connect: () => {
    queueMicrotask(() => socket.emit('secureConnect'));
    return socket;
  },
}));
const { WarmVenuePool } = await import('../src/direct-transport/warm-pool.js');

test('HTTP/1.1 agent hands out the warmed socket once, then falls back', async () => {
  const fallbackSocket = {};
  const fallback = jest
    .spyOn(Agent.prototype as unknown as { createConnection(): object }, 'createConnection')
    .mockReturnValue(fallbackSocket);
  const origin = 'https://venue.example';
  const pool = new WarmVenuePool({ allowedOrigins: [origin] });
  await pool.warmup(origin);
  const { agent } = (
    pool as unknown as { transport: { connections: Map<string, { agent: ConnectingAgent }> } }
  ).transport.connections.get(origin)!;
  const options = { host: 'venue.example' };
  const cb = () => {};

  expect(agent.createConnection(options, cb)).toBe(socket);
  expect(fallback).not.toHaveBeenCalled();
  expect(agent.createConnection(options, cb)).toBe(fallbackSocket);
  expect(fallback).toHaveBeenCalledWith(options, cb);
  expect(fallback.mock.contexts[0]).toBe(agent);

  pool.close();
  fallback.mockRestore();
});

test('an agent without createConnection fails the warmup and drops the socket', async () => {
  const proto = Agent.prototype as unknown as { createConnection: unknown };
  const original = proto.createConnection;
  proto.createConnection = undefined;
  const destroy = jest.spyOn(socket, 'destroy').mockImplementation(() => {
    socket.emit('close');
  });
  const origin = 'https://venue.example';
  const pool = new WarmVenuePool({ allowedOrigins: [origin] });
  try {
    await expect(pool.warmup(origin)).rejects.toThrow('Venue warmup failed');
    expect(destroy).toHaveBeenCalled();
  } finally {
    pool.close();
    destroy.mockRestore();
    proto.createConnection = original;
  }
});

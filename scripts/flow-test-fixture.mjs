import path from 'node:path';

// Node's socketPath accepts a local named pipe on Windows. Each test owns a
// unique temporary directory, also used as the name of its in-process pipe.
export function mockFlowSocket(dir) {
  return process.platform === 'win32' ? '\\\\.\\pipe\\' + path.basename(dir) : path.join(dir, 'mock.sock');
}

// A 1 × 1 pixel PNG for offline image and reference tests.
export const image = Buffer.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72,
  68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 4, 0, 0,
  0, 181, 28, 12, 2, 0, 0, 0, 11, 73, 68, 65, 84, 120,
  218, 99, 100, 248, 15, 0, 1, 5, 1, 1, 39, 24, 227, 102,
  0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]).toString('base64');

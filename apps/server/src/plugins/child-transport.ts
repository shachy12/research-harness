import { type ChildProcess, spawn } from 'node:child_process';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

/** The only variables passed on, so a plugin doesn't get e.g. credentials set for Harness. */
const PASSED_ON = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'TMPDIR',
  'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'USERPROFILE', 'USERNAME', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'TMP', 'PROCESSOR_ARCHITECTURE',
];
const STOP_MS = 2000;

/**
 * MCP over a Node program's stdin and stdout. Not the SDK's StdioClientTransport: that one imports
 * `node:process`, which opens this process's own stdin, and under `tsx watch` on Windows (`npm run
 * dev`) that blocks the server forever.
 */
export class ChildTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private child: ChildProcess | null = null;
  private readonly buffer = new ReadBuffer();
  private readonly args: string[];
  private readonly cwd: string;
  private readonly onOutput: (text: string) => void;

  constructor(args: string[], cwd: string, onOutput: (text: string) => void) {
    this.args = args;
    this.cwd = cwd;
    this.onOutput = onOutput;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const env: NodeJS.ProcessEnv = {};
      for (const name of PASSED_ON) if (process.env[name] !== undefined) env[name] = process.env[name];
      // Inside the desktop app execPath is Electron: this makes it plain Node.
      if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
      const child = spawn(process.execPath, this.args, { cwd: this.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      this.child = child;
      child.once('spawn', resolve);
      child.once('error', (err) => {
        reject(err);
        this.onerror?.(err);
      });
      child.once('close', () => {
        this.child = null;
        this.onclose?.();
      });
      // Writing to a program that just ended: 'close' says so.
      child.stdin.on('error', (err) => this.onerror?.(err));
      child.stderr.on('data', (d: Buffer) => this.onOutput(d.toString()));
      child.stdout.on('data', (d: Buffer) => this.read(d));
    });
  }

  private read(data: Buffer): void {
    try {
      this.buffer.append(data);
    } catch (err) {
      // Far too much without a line's end: nothing sensible can follow.
      this.onerror?.(err as Error);
      void this.close();
      return;
    }
    for (;;) {
      try {
        const message = this.buffer.readMessage();
        if (message === null) return;
        this.onmessage?.(message);
      } catch (err) {
        this.onerror?.(err as Error); // a line that isn't a message
      }
    }
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      const stdin = this.child?.stdin;
      if (!stdin?.writable) reject(new Error('It is not running.'));
      else if (stdin.write(serializeMessage(message))) resolve();
      else stdin.once('drain', resolve);
    });
  }

  /** Its stdin ends, which is the sign to stop; one that doesn't is killed. */
  async close(): Promise<void> {
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => child.kill('SIGKILL'), STOP_MS);
      child.once('close', () => {
        clearTimeout(kill);
        resolve();
      });
      child.stdin?.end();
    });
  }
}

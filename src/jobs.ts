// Background sessions: `ardan --bg "task"` runs a normal one-shot session in a
// detached process that writes to a log file. No daemon: each job is a JSON
// record, and the running process keeps that file's modified time fresh.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { configDir } from './config.ts';
import { killTree } from './tools/bash.ts';

export interface Job {
  id: string;
  name?: string;
  task: string;
  cwd: string;
  pid: number;
  started: number;
  ended?: number;
  code?: number;
  killed?: boolean;
}

const BEAT_MS = 5_000;
const LOST_MS = 30_000;

const jobsDir = (): string => path.join(configDir(), 'jobs');
const recordFile = (id: string): string => path.join(jobsDir(), `${id}.json`);
export const logFile = (id: string): string => path.join(jobsDir(), `${id}.log`);
const save = (job: Job): void => fs.writeFileSync(recordFile(job.id), JSON.stringify(job), { mode: 0o600 });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function jobStatus(job: Job): 'running' | 'done' | 'failed' | 'killed' | 'lost' {
  if (job.killed) return 'killed';
  if (job.ended) return job.code === 0 ? 'done' : 'failed';
  // a pid alone proves nothing: after a crash or reboot it may belong to another program
  try {
    return Date.now() - fs.statSync(recordFile(job.id)).mtimeMs < LOST_MS ? 'running' : 'lost';
  } catch {
    return 'lost';
  }
}

/** Newest first. */
export function listJobs(): Job[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(jobsDir()).filter((name) => name.endsWith('.json'));
  } catch {
    /* none yet */
  }
  return names
    .flatMap((name) => {
      try {
        return [JSON.parse(fs.readFileSync(path.join(jobsDir(), name), 'utf8')) as Job];
      } catch {
        return []; // being written right now
      }
    })
    .sort((a, b) => b.started - a.started);
}

/** By id, name (the newest with it) or the start of an id. */
export function findJob(selector: string | undefined): Job {
  const jobs = listJobs();
  if (!selector) throw new Error('which one? see: ardan ps');
  const exact = jobs.find((job) => job.id === selector || job.name === selector);
  const close = jobs.filter((job) => job.id.startsWith(selector));
  if (exact) return exact;
  if (close.length !== 1) throw new Error(`${close.length ? 'several background sessions match' : 'no background session called'} '${selector}', see: ardan ps`);
  return close[0];
}

/** `args` are the command-line arguments of the session, without --bg and --name. */
export function startJob(args: string[], task: string, name?: string): Job {
  if (name && listJobs().some((job) => job.name === name && jobStatus(job) === 'running')) {
    throw new Error(`a background session called '${name}' is already running`);
  }
  fs.mkdirSync(jobsDir(), { recursive: true, mode: 0o700 });
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const log = fs.openSync(logFile(id), 'a', 0o600);
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1], ...args], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', log, log],
    env: { ...process.env, ARDAN_JOB: id, NO_COLOR: '1' },
  });
  fs.closeSync(log);
  child.on('error', () => undefined); // no pid, handled below
  if (!child.pid) throw new Error('could not start the background session');
  const job: Job = { id, name, task, cwd: process.cwd(), pid: child.pid, started: Date.now() };
  save(job);
  child.unref();
  return job;
}

/** Called by the background process itself: report that it lives, and how it ended. */
export function reportJob(): void {
  const id = process.env.ARDAN_JOB;
  if (!id) return;
  delete process.env.ARDAN_JOB; // commands it runs may start ardan again
  setInterval(() => {
    try {
      fs.utimesSync(recordFile(id), new Date(), new Date());
    } catch {
      /* try again on the next beat */
    }
  }, BEAT_MS).unref();
  process.on('exit', (code) => {
    const job = JSON.parse(fs.readFileSync(recordFile(id), 'utf8')) as Job;
    save({ ...job, ended: Date.now(), code });
  });
}

export async function killJob(job: Job): Promise<void> {
  if (jobStatus(job) !== 'running') throw new Error(`${job.name || job.id} is not running (${jobStatus(job)})`);
  killTree(job.pid);
  for (let waited = 0; waited < 5_000; waited += 100) {
    try {
      process.kill(job.pid, 0);
    } catch {
      save({ ...job, ended: Date.now(), killed: true });
      return;
    }
    await sleep(100);
  }
  throw new Error(`process ${job.pid} did not stop`);
}

/** Resolves when the job is over, or with 'running' after the timeout. */
export async function waitForJob(id: string, timeoutMs = Infinity, onTick?: () => void): Promise<ReturnType<typeof jobStatus>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = listJobs().find((entry) => entry.id === id);
    const status = job ? jobStatus(job) : 'running'; // unreadable while being written
    onTick?.();
    if (status !== 'running' || Date.now() >= deadline) return status;
    await sleep(300);
  }
}

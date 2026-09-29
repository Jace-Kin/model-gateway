'use strict';
// 进程守护：父进程 spawn 子进程跑 server.js，子进程退出（崩溃/未捕获异常）自动拉起，退避重启。
// 启动方式：node watchdog.js（替代 node server.js），start.bat 已改为调用本文件。
// 手动停止：Ctrl+C（父进程会转发 SIGINT 给子进程并退出，不会拉起）。
// 运行态写入 gateway.watchdog.status.json：供 server.js 读取并在管理台/告警中暴露崩溃循环。
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { createLogger } = require('./lib/logger');
const { atomicWriteJson } = require('./lib/atomic-file');

const CHILD = path.join(__dirname, 'server.js');
const STATUS_PATH = path.join(__dirname, 'gateway.watchdog.status.json');
const MAX_BACKOFF_MS = 30 * 1000;
const BASE_BACKOFF_MS = 1000;
const STABLE_AFTER_MS = 60 * 1000;
const RECENT_WINDOW_MS = 10 * 60 * 1000;
const LOOP_THRESHOLD = 3; // 10 分钟内重启超过该次数视为崩溃循环

let backoff = BASE_BACKOFF_MS;
let child = null;
let childStartedAt = 0;
let shuttingDown = false;
let startedAt = Date.now();
let totalRestarts = 0;
let lastExit = null;
const restartTimes = [];

const logger = createLogger({ logPath: path.join(__dirname, 'gateway.watchdog.log') });
function log(msg) { logger.info(msg); }

function writeStatus() {
  const now = Date.now();
  const recent = restartTimes.filter((t) => now - t <= RECENT_WINDOW_MS).length;
  const status = {
    updatedAt: new Date(now).toISOString(),
    startedAt: new Date(startedAt).toISOString(),
    totalRestarts,
    recentRestarts: recent,
    crashLoop: recent >= LOOP_THRESHOLD,
    backoffMs: backoff,
    stable: !!(child && child.exitCode === null && now - childStartedAt >= STABLE_AFTER_MS),
    childStartedAt: childStartedAt ? new Date(childStartedAt).toISOString() : null,
    lastExit,
  };
  try { atomicWriteJson(STATUS_PATH, status); } catch (_) { /* 状态文件失败不影响守护 */ }
}

function start() {
  if (shuttingDown) return;
  child = spawn(process.execPath, [CHILD], { stdio: 'inherit' });
  childStartedAt = Date.now();
  log(`启动子进程 pid=${child.pid}`);
  writeStatus();
  let restartScheduled = false;
  const scheduleRestart = (reason) => {
    if (shuttingDown || restartScheduled) return;
    restartScheduled = true;
    totalRestarts += 1;
    restartTimes.push(Date.now());
    lastExit = { reason, at: new Date().toISOString() };
    writeStatus();
    log(`${reason}，${backoff}ms 后自动重启（累计重启 ${totalRestarts} 次）`);
    setTimeout(() => {
      restartScheduled = false;
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      start();
    }, backoff);
  };
  child.on('error', (error) => scheduleRestart(`子进程启动失败: ${error.message}`));
  child.on('exit', (code, signal) => {
    if (shuttingDown) return;
    scheduleRestart(`子进程退出 code=${code} signal=${signal}`);
  });
}

// 子进程稳定运行满 STABLE_AFTER_MS 视为健康，重置退避；显式比较 spawnTime 避免首拍偏差
setInterval(() => {
  if (child && child.exitCode === null && Date.now() - childStartedAt >= STABLE_AFTER_MS) {
    if (backoff !== BASE_BACKOFF_MS) backoff = BASE_BACKOFF_MS;
  }
  writeStatus();
}, 10000).unref();

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (child) child.kill(signal);
  setTimeout(() => process.exit(0), 1500);
}

process.on('SIGINT', () => { log('收到退出信号，转发给子进程'); shutdown('SIGINT'); });
process.on('SIGTERM', () => shutdown('SIGTERM'));

writeStatus();
start();

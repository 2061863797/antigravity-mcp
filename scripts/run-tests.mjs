import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 显式传入文件路径，兼容 Windows cmd.exe 不展开通配符的 Node 20 测试入口。
const directory = fileURLToPath(new URL('../test/', import.meta.url));
const files = fs.readdirSync(directory).filter(name => name.endsWith('.test.ts')).sort().map(name => path.join(directory, name));
if (!files.length) throw new Error('No .test.ts files found');
// 独立 worker 不继承测试进程里对 os.homedir 的替换。连同 agy 插件一起隔离，避免改动用户配置。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-test-home-'));
try {
  // PowerShell 的编译器在 TEMP 含不可编码字符时需要可用的 LocalApplicationData。
  if (process.platform === 'win32') fs.mkdirSync(path.join(home, 'AppData', 'Local'), { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, ANTIGRAVITY_MCP_STATE_HOME: undefined };
  const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', '--import', 'tsx', ...process.argv.slice(2), ...files],
    { stdio: 'inherit', windowsHide: true, env });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally { fs.rmSync(home, { recursive: true, force: true }); }

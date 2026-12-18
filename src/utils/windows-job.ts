import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { publishNewText, stateHome } from './task-store.js';
import { rememberIdentity, requireSelfIdentity, powershellPath } from './process-identity.js';

// MCP 客户端可能只传递少量环境变量。worker 和 agy 都要能按名称启动 PowerShell 与守卫批处理。
function windowsEnvironment(input: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...input };
  const root = process.env.SystemRoot || 'C:\\Windows';
  const system = path.join(root, 'System32');
  const defaults: Record<string, string> = {
    SystemRoot: root, WINDIR: root, ComSpec: path.join(system, 'cmd.exe'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD'
  };
  for (const [name, fallback] of Object.entries(defaults)) {
    // Windows 环境变量不区分大小写，合并后不能让空的同名键遮住有效值。
    let value = fallback;
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() !== name.toLowerCase()) continue;
      if (env[key]?.trim()) value = env[key]!;
      delete env[key];
    }
    env[name] = value;
  }
  const paths = new Set([path.dirname(process.execPath), system, path.dirname(powershellPath)]);
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() !== 'path') continue;
    for (const entry of env[key]?.split(path.delimiter) ?? []) if (entry) paths.add(entry);
    delete env[key];
  }
  env.Path = [...paths].join(path.delimiter);
  return env;
}

export async function startWindowsWorker(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
  // 由 Windows 创建独立 worker，避免继承客户端的进程树和 Job；环境通过内存传递。
  const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::Error.WriteLine('AGY_MCP_WORKER_STAGE=ENVIRONMENT')
$command = [Environment]::GetEnvironmentVariable('AGY_MCP_WORKER_COMMAND', [EnvironmentVariableTarget]::Process)
$directory = [Environment]::GetEnvironmentVariable('AGY_MCP_WORKER_CWD', [EnvironmentVariableTarget]::Process)
[Console]::Error.WriteLine('AGY_MCP_WORKER_STAGE=ENVIRONMENT_CLEAR')
[Environment]::SetEnvironmentVariable('AGY_MCP_WORKER_COMMAND', $null, [EnvironmentVariableTarget]::Process)
[Environment]::SetEnvironmentVariable('AGY_MCP_WORKER_CWD', $null, [EnvironmentVariableTarget]::Process)
[Console]::Error.WriteLine('AGY_MCP_WORKER_STAGE=ENVIRONMENT_ENUMERATE')
$variables = [Environment]::GetEnvironmentVariables()
$block = [string[]]@(foreach ($key in $variables.Keys) { $key + '=' + $variables[$key] })
[Console]::Error.WriteLine('AGY_MCP_WORKER_STAGE=CIM_MODULE')
# 使用 Windows PowerShell 自带模块的明确路径，避免启动过程递归发现用户或全局模块。
Import-Module -Name ($PSHOME + '\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1') -ErrorAction Stop
Import-Module -Name ($PSHOME + '\Modules\CimCmdlets\CimCmdlets.psd1') -ErrorAction Stop
[Console]::Error.WriteLine('AGY_MCP_WORKER_STAGE=CIM_STARTUP_INFO')
$startup = New-CimInstance -Namespace root/cimv2 -ClassName Win32_ProcessStartup -ClientOnly -Property @{
    ShowWindow = [uint16]0
    CreateFlags = [uint32]0x01000608
    EnvironmentVariables = $block
}
[Console]::Error.WriteLine('AGY_MCP_WORKER_STAGE=CIM_CREATE')
$created = Invoke-CimMethod -Namespace root/cimv2 -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = $command
    CurrentDirectory = $directory
    ProcessStartupInformation = $startup
}
[Console]::Error.WriteLine('AGY_MCP_WORKER_STAGE=CIM_RETURN=' + $created.ReturnValue)
if ($created.ReturnValue -ne 0) { throw "WORKER_START_FAILED: Windows process creation returned $($created.ReturnValue)" }
[Console]::Error.WriteLine('AGY_MCP_WORKER_STAGE=PROCESS_IDENTITY')
$worker = [Diagnostics.Process]::GetProcessById([int]$created.ProcessId)
try {
    $handle = $worker.Handle
    [Console]::Out.Write((@{ pid = $created.ProcessId; createdAt = $worker.StartTime.ToUniversalTime().ToFileTimeUtc().ToString() } | ConvertTo-Json -Compress))
} finally { $worker.Dispose() }
[Console]::Error.WriteLine('AGY_MCP_WORKER_STAGE=COMPLETE')`;
  let stdout: string;
  try {
    ({ stdout } = await promisify(execFile)(powershellPath, ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: 10000, maxBuffer: 8192,
      env: { ...windowsEnvironment(env), AGY_MCP_WORKER_COMMAND: formatCommandLine(executable, args), AGY_MCP_WORKER_CWD: cwd }
    }));
  } catch (error) {
    const failure = error as Error & { code?: number | string | null; signal?: string | null; killed?: boolean; stderr?: string };
    const diagnostic = JSON.stringify({ code: failure.code ?? null, signal: failure.signal ?? null, killed: failure.killed ?? false });
    const message = String(error), stderr = typeof failure.stderr === 'string' ? failure.stderr.slice(-8192) : '';
    throw new Error(`WORKER_START_FAILED: ${message}\nWindows startup diagnostic: ${diagnostic}${stderr && !message.includes(stderr) ? '\n' + stderr : ''}`, { cause: error });
  }
  const identity = JSON.parse(stdout.trim()) as { pid: number; createdAt: string };
  const pid = identity.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('WORKER_START_FAILED: Windows did not return a worker PID');
  if (!/^[0-9]{1,30}$/.test(identity.createdAt)) throw new Error('WORKER_START_FAILED: Windows did not return a worker creation time');
  rememberIdentity(pid, identity.createdAt);
  return pid;
}

export function formatCommandLine(executable: string, args: string[]): string {
  const parts = [executable, ...args];
  return parts.map(arg => {
    if (arg.length === 0) return '""';
    if (/[\s"\t\n\v]/.test(arg)) {
      return '"' + arg.replace(/(\\*)(")/g, '$1$1\\$2').replace(/(\\+)$/, '$1$1') + '"';
    }
    return arg;
  }).join(' ');
}

function prepareWindowsJobLauncher(): string {
  const digest = crypto.createHash('sha256').update(LAUNCHER_CONTENT).digest('hex').slice(0, 16);
  const launcher = path.join(stateHome(), '.gemini', 'antigravity-mcp-bin', 'job-launcher-' + digest + '.ps1');
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  // Publish a fully written script before any other worker can read it. Never replace an
  // existing hash-named file: validate the existing winner and fail closed on a mismatch.
  if (!fs.existsSync(launcher)) publishNewText(launcher, LAUNCHER_CONTENT);
  if (!fs.lstatSync(launcher).isFile() || fs.readFileSync(launcher, 'utf8') !== LAUNCHER_CONTENT) throw new Error('Launcher integrity mismatch');
  return launcher;
}

export interface WindowsJobReceipt { file: string; token: string }
const launcherArgs = (launcher: string) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', launcher];

function jobEnvironment(inherited: NodeJS.ProcessEnv, proof?: WindowsJobReceipt): NodeJS.ProcessEnv {
  const env = windowsEnvironment(inherited);
  for (const key of Object.keys(env)) if (/^AGY_MCP_JOB_(WATCHER|PROOF_FILE|PROOF_TOKEN)$/i.test(key)) delete env[key];
  Object.assign(env, { AGY_MCP_OWNER_PID: String(process.pid), AGY_MCP_OWNER_CREATED_AT: requireSelfIdentity() });
  if (proof) Object.assign(env, { AGY_MCP_JOB_PROOF_FILE: proof.file, AGY_MCP_JOB_PROOF_TOKEN: proof.token });
  return env;
}

export function prepareWindowsLaunch(executable: string, args: string[], cwd: string, inherited: NodeJS.ProcessEnv, proof?: WindowsJobReceipt) {
  const launcher = prepareWindowsJobLauncher();
  const env = jobEnvironment(inherited, proof);
  Object.assign(env, { AGY_MCP_COMMANDLINE: formatCommandLine(executable, args), AGY_MCP_CWD: cwd });
  return { executable: powershellPath, args: launcherArgs(launcher), env, launcher };
}

// CIM starts the observer outside the worker's Job/host tree. A separate Node process
// owns the PowerShell observer's stdio; direct CIM PowerShell launch is unreliable.
const windowsWitnessHost = [
  'const {spawn}=require("node:child_process");',
  'const [exe,script]=process.argv.slice(1);',
  'const child=spawn(exe,["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",script],{windowsHide:true,stdio:"ignore"});',
  'child.once("error",()=>{process.exitCode=1;});',
  'child.once("close",code=>{process.exitCode=code??1;});',
].join('');

export function startWindowsJobObserver(launcher: string, proof: WindowsJobReceipt): Promise<number> {
  return startWindowsWorker(process.execPath, ['-e', windowsWitnessHost, powershellPath, launcher],
    path.dirname(process.execPath), { ...jobEnvironment(process.env, proof), AGY_MCP_JOB_WATCHER: '1' });
}

export function hasWindowsJobReceipt({ file, token }: WindowsJobReceipt): boolean {
  try { return fs.lstatSync(file).isFile() && fs.readFileSync(file, 'utf8') === token; }
  catch { return false; }
}

// Windows PowerShell reads BOM-less scripts with the system code page: keep this text ASCII.
const LAUNCHER_CONTENT = `$ErrorActionPreference = "Stop"
Import-Module -Name ($PSHOME + '\\Modules\\Microsoft.PowerShell.Utility\\Microsoft.PowerShell.Utility.psd1') -ErrorAction Stop
$originalTemp = [Environment]::GetEnvironmentVariable('TEMP', [EnvironmentVariableTarget]::Process)
$originalTmp = [Environment]::GetEnvironmentVariable('TMP', [EnvironmentVariableTarget]::Process)
$compilerTemp = [IO.Path]::GetTempPath()
$encoding = [Text.Encoding]::Default
# The legacy Windows PowerShell compiler requires an ANSI-compatible temporary path.
if ($encoding.GetString($encoding.GetBytes($compilerTemp)) -cne $compilerTemp) {
    # An isolated USERPROFILE can redirect the known folder while LOCALAPPDATA stays usable.
    $compilerTemp = $null
    foreach ($localData in @([Environment]::GetFolderPath('LocalApplicationData'), $env:LOCALAPPDATA)) {
        if (![IO.Path]::IsPathRooted($localData)) { continue }
        $candidate = [IO.Path]::Combine($localData, 'Temp')
        if ($encoding.GetString($encoding.GetBytes($candidate)) -cne $candidate) { continue }
        [void][IO.Directory]::CreateDirectory($candidate)
        $compilerTemp = $candidate
        break
    }
    if (!$compilerTemp) { throw 'Windows PowerShell compiler requires an ANSI-compatible temporary directory; set TEMP and TMP to a writable compatible path' }
}
try {
    [Environment]::SetEnvironmentVariable('TEMP', $compilerTemp, [EnvironmentVariableTarget]::Process)
    [Environment]::SetEnvironmentVariable('TMP', $compilerTemp, [EnvironmentVariableTarget]::Process)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public class SuspendedJobLauncher {
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    public static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    public static extern IntPtr OpenJobObject(uint desiredAccess, bool inheritHandle, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetInformationJobObject(IntPtr hJob, int JobObjectInfoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(uint access, bool inherit, int processId);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
    public struct STARTUPINFO {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    public static extern bool CreateProcess(
        string lpApplicationName,
        string lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr GetStdHandle(int nStdHandle);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info, uint size, IntPtr returned);
    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION {
        public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
    }
    const uint CREATE_SUSPENDED = 0x00000004;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const int JobObjectExtendedLimitInformation = 9;

    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryLimit;
        public UIntPtr PeakJobMemoryLimit;
    }

    // Publish the proof in the process doing the kernel query, before disposing
    // its Job handle or returning to the PowerShell host with closed worker pipes.
    static void PublishJobProof(string file, string token) {
        if (String.IsNullOrEmpty(file) || String.IsNullOrEmpty(token) || HasMarker(file, token)) return;
        string temporary = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try {
            byte[] bytes = System.Text.Encoding.ASCII.GetBytes(token);
            using (var stream = new System.IO.FileStream(temporary, System.IO.FileMode.CreateNew, System.IO.FileAccess.Write, System.IO.FileShare.None)) {
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush(true);
            }
            // Never truncate the other writer's receipt. File.Move here cannot replace its destination.
            try { System.IO.File.Move(temporary, file); }
            catch (System.IO.IOException) { if (!HasMarker(file, token)) throw; }
        } catch (Exception ex) {
            try { Console.Error.WriteLine("AGY_MCP_JOB_PROOF_FAILURE: " + ex.Message); } catch {}
        } finally { try { System.IO.File.Delete(temporary); } catch {} }
    }

    static string JobName(string token) {
        if (String.IsNullOrEmpty(token)) return null;
        Guid id;
        if (!Guid.TryParseExact(token, "D", out id)) throw new Exception("Invalid Job proof token");
        return @"Global\\AntigravityMcpJob-" + token;
    }

    static bool HasMarker(string file, string token) {
        try { return System.IO.File.ReadAllText(file) == token; } catch { return false; }
    }

    static bool ReadActiveCount(IntPtr job, out uint active) {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting;
        active = 0;
        if (!QueryInformationJobObject(job, 1, out accounting, (uint)Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)), IntPtr.Zero)) return false;
        active = accounting.ActiveProcesses;
        return true;
    }

    // Run from a separately created CIM process, not from the worker's process
    // group. Its own Job handle remains valid if the launcher and worker die.
    public static int WatchJob(string proofFile, string token, int ownerPid, string ownerCreatedAt) {
        IntPtr owner = OpenProcess(0x00101000, false, ownerPid);
        if (owner == IntPtr.Zero) return 2;
        IntPtr job = IntPtr.Zero;
        try {
            long createdAt, exitedAt, kernelTime, userTime;
            if (!GetProcessTimes(owner, out createdAt, out exitedAt, out kernelTime, out userTime) || createdAt.ToString() != ownerCreatedAt) return 2;
            for (int attempt = 0; attempt < 500; attempt++) {
                // The launcher may already have proven that CreateProcess failed without a child.
                if (HasMarker(proofFile, token)) return 0;
                if (HasMarker(proofFile + ".armed", token)) {
                    job = OpenJobObject(0x000c, false, JobName(token)); // QUERY | TERMINATE
                    if (job != IntPtr.Zero) break;
                }
                if (WaitForSingleObject(owner, 0) == 0) return 2;
                System.Threading.Thread.Sleep(25);
            }
            if (job == IntPtr.Zero) return 2;
            System.IO.File.WriteAllText(proofFile + ".watching", token);
            bool stopRequested = false;
            while (true) {
                uint active;
                if (!ReadActiveCount(job, out active)) return 2;
                if (active == 0) {
                    PublishJobProof(proofFile, token);
                    return HasMarker(proofFile, token) ? 0 : 2;
                }
                if (!stopRequested && (WaitForSingleObject(owner, 0) == 0 || HasMarker(proofFile + ".stop", token))) {
                    stopRequested = TerminateJobObject(job, 1);
                }
                System.Threading.Thread.Sleep(50);
            }
        } finally {
            if (job != IntPtr.Zero) CloseHandle(job);
            CloseHandle(owner);
        }
    }

    static bool WaitForEmptyAndPublish(IntPtr job, string proofFile, string proofToken) {
        for (int attempt = 0; attempt < 400; attempt++) {
            uint active;
            if (!ReadActiveCount(job, out active)) return false;
            if (active == 0) { PublishJobProof(proofFile, proofToken); return true; }
            System.Threading.Thread.Sleep(20);
        }
        return false;
    }

    static void StopBeforeResume(IntPtr job, string proofFile, string token) {
        try { TerminateJobObject(job, 1); WaitForEmptyAndPublish(job, proofFile, token); }
        finally { CloseHandle(job); }
    }

    public static int RunInJob(string cmdLine, string cwd, int ownerPid, string ownerCreatedAt, string proofFile, string proofToken) {
        IntPtr hJob = CreateJobObject(IntPtr.Zero, JobName(proofToken));
        int createError = Marshal.GetLastWin32Error();
        if (hJob == IntPtr.Zero) return -1;
        if (!String.IsNullOrEmpty(proofToken) && createError == 183) { CloseHandle(hJob); throw new Exception("Job name already in use"); }

        JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

        int length = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr pInfo = Marshal.AllocHGlobal(length);
        Marshal.StructureToPtr(info, pInfo, false);
        bool configured = SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, pInfo, (uint)length);
        Marshal.FreeHGlobal(pInfo);
        if (!configured) { CloseHandle(hJob); throw new System.ComponentModel.Win32Exception(); }

        STARTUPINFO si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        si.dwFlags = 0x100;
        si.hStdInput = GetStdHandle(-10);
        si.hStdOutput = GetStdHandle(-11);
        si.hStdError = GetStdHandle(-12);
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();

        bool created = CreateProcess(null, cmdLine, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | 0x08000000, IntPtr.Zero, cwd, ref si, out pi);
        if (!created) {
            int code = Marshal.GetLastWin32Error();
            // CreateProcess failed before any child existed.
            uint active;
            if (ReadActiveCount(hJob, out active) && active == 0) PublishJobProof(proofFile, proofToken);
            CloseHandle(hJob);
            throw new System.ComponentModel.Win32Exception(code);
        }

        if (!AssignProcessToJobObject(hJob, pi.hProcess)) {
            TerminateProcess(pi.hProcess, 1); CloseHandle(pi.hThread); CloseHandle(pi.hProcess); CloseHandle(hJob);
            throw new System.ComponentModel.Win32Exception();
        }
        if (!String.IsNullOrEmpty(proofFile)) {
            try {
                // Arm only after the process is already in the Job but still
                // suspended. No instructions execute before the independent
                // watcher has acquired its own handle.
                System.IO.File.WriteAllText(proofFile + ".armed", proofToken);
                for (int attempt = 0; attempt < 400 && !HasMarker(proofFile + ".watching", proofToken); attempt++) {
                    System.Threading.Thread.Sleep(25);
                }
                if (!HasMarker(proofFile + ".watching", proofToken)) throw new Exception("JOB_WITNESS_UNAVAILABLE");
            } catch {
                CloseHandle(pi.hThread); CloseHandle(pi.hProcess); StopBeforeResume(hJob, proofFile, proofToken); throw;
            }
        }
        // Verify the original worker before resuming AGY. The independent
        // witness then covers a worker or launcher exit after this handshake.
        IntPtr owner = OpenProcess(0x00101000, false, ownerPid);
        if (owner == IntPtr.Zero) { CloseHandle(pi.hThread); CloseHandle(pi.hProcess); StopBeforeResume(hJob, proofFile, proofToken); throw new Exception("Owner process is unavailable"); }
        long createdAt, exitedAt, kernelTime, userTime;
        if (!GetProcessTimes(owner, out createdAt, out exitedAt, out kernelTime, out userTime) || createdAt.ToString() != ownerCreatedAt ||
            WaitForSingleObject(owner, 0) != 258) {
            CloseHandle(owner); CloseHandle(pi.hThread); CloseHandle(pi.hProcess); StopBeforeResume(hJob, proofFile, proofToken); throw new Exception("Owner process identity changed or worker exited");
        }
        if (ResumeThread(pi.hThread) == 0xFFFFFFFF) {
            CloseHandle(owner); CloseHandle(pi.hThread); CloseHandle(pi.hProcess); StopBeforeResume(hJob, proofFile, proofToken);
            throw new Exception("Could not resume the suspended process");
        }
        CloseHandle(pi.hThread);
        bool stopRequested = false;
        while (WaitForSingleObject(pi.hProcess, 100) == 258) {
            if (WaitForSingleObject(owner, 0) == 0) { stopRequested = TerminateJobObject(hJob, 1); break; }
        }
        CloseHandle(owner);
        uint exitCode;
        GetExitCodeProcess(pi.hProcess, out exitCode);
        CloseHandle(pi.hProcess);

        if (!stopRequested) TerminateJobObject(hJob, 0);
        // Query the actual job even if termination reports it was already
        // draining. Only ActiveProcesses == 0 can authorize a release.
        try {
            if (!WaitForEmptyAndPublish(hJob, proofFile, proofToken)) throw new Exception("PROCESS_TERMINATION_UNCONFIRMED");
        } finally { CloseHandle(hJob); }

        return (int)exitCode;
    }
}
"@
} finally {
    [Environment]::SetEnvironmentVariable('TEMP', $originalTemp, [EnvironmentVariableTarget]::Process)
    [Environment]::SetEnvironmentVariable('TMP', $originalTmp, [EnvironmentVariableTarget]::Process)
}

$cmdLine = [Environment]::GetEnvironmentVariable('AGY_MCP_COMMANDLINE', [EnvironmentVariableTarget]::Process)
$cwd = [Environment]::GetEnvironmentVariable('AGY_MCP_CWD', [EnvironmentVariableTarget]::Process)
$ownerPid = [int][Environment]::GetEnvironmentVariable('AGY_MCP_OWNER_PID', [EnvironmentVariableTarget]::Process)
$ownerCreatedAt = [Environment]::GetEnvironmentVariable('AGY_MCP_OWNER_CREATED_AT', [EnvironmentVariableTarget]::Process)
$proofFile = [Environment]::GetEnvironmentVariable('AGY_MCP_JOB_PROOF_FILE', [EnvironmentVariableTarget]::Process)
$proofToken = [Environment]::GetEnvironmentVariable('AGY_MCP_JOB_PROOF_TOKEN', [EnvironmentVariableTarget]::Process)
if ([Environment]::GetEnvironmentVariable('AGY_MCP_JOB_WATCHER', [EnvironmentVariableTarget]::Process) -eq '1') {
    exit ([SuspendedJobLauncher]::WatchJob($proofFile, $proofToken, $ownerPid, $ownerCreatedAt))
}
[Environment]::SetEnvironmentVariable('AGY_MCP_JOB_PROOF_FILE', $null, [EnvironmentVariableTarget]::Process)
[Environment]::SetEnvironmentVariable('AGY_MCP_JOB_PROOF_TOKEN', $null, [EnvironmentVariableTarget]::Process)
[Environment]::SetEnvironmentVariable('AGY_MCP_COMMANDLINE', $null, [EnvironmentVariableTarget]::Process)
[Environment]::SetEnvironmentVariable('AGY_MCP_CWD', $null, [EnvironmentVariableTarget]::Process)
[Environment]::SetEnvironmentVariable('AGY_MCP_OWNER_PID', $null, [EnvironmentVariableTarget]::Process)
[Environment]::SetEnvironmentVariable('AGY_MCP_OWNER_CREATED_AT', $null, [EnvironmentVariableTarget]::Process)
try {
    $code = [SuspendedJobLauncher]::RunInJob($cmdLine, $cwd, $ownerPid, $ownerCreatedAt, $proofFile, $proofToken)
    exit $code
} catch {
    [Console]::Error.WriteLine("AGY_MCP_JOB_FAILURE: " + $_.Exception.Message)
    exit 255
}
`;

/**
 * Windows: whose process serves a named pipe.
 *
 * Pipe names are machine-wide and go to whoever asks first, so while the daemon is down another account can
 * take its name. Node cannot ask about its own handle, so a helper opens the same name again: the bundled
 * cteno-host-cli, or Windows PowerShell, which starts much slower, where there is none that can. One helper serves
 * all connections of this process; every connection is asked about anew, because the holder of a name can change
 * at any time.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Socket } from 'node:net';
import { win32 } from 'node:path';
import { createInterface } from 'node:readline';
import { resolveDaemonBinary } from './daemon.js';
import { SdkError } from './index.js';

/**
 * Reads "<id> <pipe name>" lines, answers "<id> OWN", "<id> OTHER <account>" or "<id> FAILED <why>".
 * What an elevated administrator makes belongs to the group Administrators (S-1-5-32-544), which does not
 * say which administrator: there the process is asked.
 */
const SCRIPT = [
  "$ErrorActionPreference='Stop'",
  '$u=New-Object Text.UTF8Encoding $false',
  '[Console]::InputEncoding=$u',
  '[Console]::OutputEncoding=$u',
  '$t=[Security.Principal.SecurityIdentifier]',
  '$me=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  '$k=$null',
  'while($null -ne ($l=[Console]::In.ReadLine())){' + [
    "$n=$l.IndexOf(' ')",
    '$c=$null',
    'try{' + [
      "$c=New-Object IO.Pipes.NamedPipeClientStream('.',$l.Substring($n+1),[IO.Pipes.PipeAccessRights]::Read,[IO.Pipes.PipeOptions]::None,[Security.Principal.TokenImpersonationLevel]::Identification,[IO.HandleInheritability]::None)",
      '$c.Connect(10000)',
      '$o=$c.GetAccessControl().GetOwner($t)',
      "if($o.Value -eq 'S-1-5-32-544'){" + [
        "if(-not $k){$k=Add-Type -PassThru -Name P -Namespace Cteno -MemberDefinition '" + [
          '[DllImport("kernel32.dll",SetLastError=true)] public static extern bool GetNamedPipeServerProcessId(Microsoft.Win32.SafeHandles.SafePipeHandle h,out uint p);',
          '[DllImport("kernel32.dll",SetLastError=true)] public static extern IntPtr OpenProcess(uint a,bool i,uint p);',
          '[DllImport("advapi32.dll",SetLastError=true)] public static extern bool OpenProcessToken(IntPtr p,uint a,out IntPtr t);',
          '[DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);',
        ].join(' ') + "'}",
        '[uint32]$p=0',
        '$h=[IntPtr]::Zero',
        "if(-not $k::GetNamedPipeServerProcessId($c.SafePipeHandle,[ref]$p)){throw 'the process serving it could not be determined'}",
        '$q=$k::OpenProcess(0x1000,$false,$p)',
        'try{if(-not $k::OpenProcessToken($q,10,[ref]$h)){throw "process $p could not be asked for its account"};$o=(New-Object Security.Principal.WindowsIdentity $h).User}finally{[void]$k::CloseHandle($h);[void]$k::CloseHandle($q)}',
      ].join(';') + '}',
      "if($o.Value -eq $me){$a='OWN'}else{try{$w=$o.Translate([Security.Principal.NTAccount]).Value}catch{$w=$o.Value};$a='OTHER '+$w}",
    ].join(';') + "}catch{$a='FAILED '+($_.Exception.Message -replace '\\s+',' ')}finally{if($c){$c.Dispose()}}",
    "[Console]::Out.WriteLine($l.Substring(0,$n)+' '+$a)",
  ].join(';') + '}',
].join(';');

const CHECK_LIMIT_MS = 30_000;
/** A program that has its connection does not need the helper any more. */
const IDLE_MS = 60_000;

interface Helper {
  child: ChildProcessWithoutNullStreams;
  waiting: Map<number, { name: string; answer: (answer: string) => void }>;
  idle?: NodeJS.Timeout;
}
let helper: Helper | undefined;
let lastId = 0;

/** False once the bundled program turned out not to know the question (an older one, or a custom build). */
let bundled = true;

function spawnHelper(): ChildProcessWithoutNullStreams {
  if (bundled) {
    try { return spawn(resolveDaemonBinary().path, ['__pipe-owner'], { windowsHide: true }); } catch { bundled = false; }
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Set by PowerShell 7 for its own modules, which Windows PowerShell cannot load.
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  const shell = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', SCRIPT], { env, windowsHide: true });
}

function start(): Helper {
  const started: Helper = { child: spawnHelper(), waiting: new Map() };
  run(started);
  return started;
}

function run(started: Helper): void {
  const { child } = started;
  const native = bundled;
  let complaint = '';
  let answered = false;
  let over = false;
  const gone = (why: string) => {
    if (over) return;
    over = true;
    if (native && !answered && started.waiting.size) {
      bundled = false;
      started.child = spawnHelper();
      run(started);
      for (const [id, { name }] of started.waiting) started.child.stdin.write(`${id} ${name}\n`);
      return;
    }
    if (helper === started) helper = undefined;
    clearTimeout(started.idle);
    for (const { answer } of [...started.waiting.values()]) answer(`FAILED ${complaint.trim() || why}`);
  };
  child.stderr.setEncoding('utf8').on('data', (text: string) => { complaint = (complaint + text).slice(-2000); });
  child.stdin.on('error', () => {});
  child.on('error', error => gone(error.message));
  child.on('close', code => gone(`the program that checks it ended with ${code}`));
  createInterface({ input: child.stdout }).on('line', line => {
    const [, id, answer] = /^(\d+) ((?:OWN|OTHER|FAILED)\b.*)$/.exec(line) ?? [];
    if (!answer) return;
    answered = true;
    started.waiting.get(Number(id))?.answer(answer);
  });
  // It ends with this process, and never keeps it running: a check has an open connection for that.
  child.unref();
  for (const stream of [child.stdin, child.stdout, child.stderr]) (stream as unknown as Socket).unref();
}

function rest(current: Helper): void {
  clearTimeout(current.idle);
  current.idle = setTimeout(() => {
    if (current.waiting.size) return;
    if (helper === current) helper = undefined;
    current.child.stdin.end();
  }, IDLE_MS).unref();
}

/** Start the helper ahead of the first check, while the connection is still being made. */
export function prepareOwnerCheck(): void {
  if (process.platform !== 'win32' || helper) return;
  helper = start();
  rest(helper);
}

/**
 * Calls `ready` once the server of the connected `socket` is known to run as this account, else `fail`; send
 * nothing before. Only Windows needs the question: elsewhere `ready` is called at once. Returns a function that
 * drops the question.
 *
 * The answer is about `socket` although another handle is asked: all instances of a name share the owner its
 * first one set, and the name cannot pass to somebody else while the server side of `socket` lives. When that
 * side is gone, so is `socket`.
 */
export function afterOwnerCheck(socket: Socket, path: string, ready: () => void, fail: (error: SdkError) => void): () => void {
  if (process.platform !== 'win32') { ready(); return () => {}; }
  const name = /^[\\/]{2}[.?][\\/]pipe[\\/](.+)$/i.exec(path)?.[1];
  if (!name) {
    fail(new SdkError('TRANSPORT', `${path} is not a pipe of this computer, so its account cannot be checked. Nothing was sent`));
    return () => {};
  }
  prepareOwnerCheck();
  const current = helper!;
  const id = ++lastId;
  const drop = () => {
    clearTimeout(limit); socket.off('close', closed);
    current.waiting.delete(id); rest(current);
  };
  const refuse = (message: string) => { drop(); fail(new SdkError('TRANSPORT', message)); };
  const closed = () => refuse('Connection closed');
  const limit = setTimeout(() => { refuse(`Could not check in time which account serves ${path}, so nothing was sent`); current.child.kill(); }, CHECK_LIMIT_MS);
  socket.once('close', closed);
  current.waiting.set(id, { name, answer: answer => {
    if (answer === 'OWN') { drop(); ready(); }
    else if (answer.startsWith('OTHER ')) refuse(`${path} is held by another account (${answer.slice(6)}), not by your Cteno. Nothing was sent`);
    else refuse(`Could not check which account serves ${path}, so nothing was sent: ${answer.replace(/^FAILED /, '')}`);
  } });
  current.child.stdin.write(`${id} ${name}\n`);
  return drop;
}

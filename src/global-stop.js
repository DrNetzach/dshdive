// Windows OS-level unfocused emergency stop watcher via Win32 RegisterHotKey.
// Uses a hidden inline PowerShell -EncodedCommand message loop (zero CPU polling,
// no execution-policy changes, no daemon, exits automatically on parent exit or stdin close).
// On non-Windows or if hotkey registration fails, reports unavailable so Host stays read-only.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

// Primary: Ctrl + Alt + Esc (0x4000 MOD_NOREPEAT | 0x0002 MOD_CONTROL | 0x0001 MOD_ALT, VK_ESCAPE 0x1B)
// Fallback: Ctrl + Shift + Pause (0x4000 | 0x0002 | 0x0004, VK_PAUSE 0x13)
const PS_WATCHER_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

public static class DiveGlobalStop {
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }

  [StructLayout(LayoutKind.Sequential)]
  public struct MSG {
    public IntPtr hwnd;
    public uint message;
    public UIntPtr wParam;
    public IntPtr lParam;
    public uint time;
    public POINT pt;
  }

  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool UnregisterHotKey(IntPtr hWnd, int id);

  [DllImport("user32.dll")]
  public static extern bool PeekMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax, uint wRemoveMsg);

  [DllImport("user32.dll")]
  public static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

  [DllImport("user32.dll")]
  public static extern bool PostThreadMessage(uint idThread, uint Msg, UIntPtr wParam, IntPtr lParam);

  [DllImport("kernel32.dll")]
  public static extern uint GetCurrentThreadId();

  public const uint WM_HOTKEY = 0x0312;
  public const uint WM_QUIT = 0x0012;

  public static int Run(int parentPid) {
    uint mainThread = GetCurrentThreadId();
    MSG initMsg;
    PeekMessage(out initMsg, IntPtr.Zero, 0, 0, 0);
    int hotkeyId = 7419;
    string label = "Ctrl+Alt+Esc";
    bool ok = RegisterHotKey(IntPtr.Zero, hotkeyId, 0x4003u, 0x1Bu);
    if (!ok) {
      label = "Ctrl+Shift+Pause";
      ok = RegisterHotKey(IntPtr.Zero, hotkeyId, 0x4006u, 0x13u);
    }
    if (!ok) {
      int err = Marshal.GetLastWin32Error();
      Console.Out.WriteLine("{\\"event\\":\\"failed\\",\\"code\\":" + err + "}");
      Console.Out.Flush();
      return 2;
    }

    // Watch stdin EOF and parent process exit so this helper never outlives Host.
    Thread stdinWatcher = new Thread(() => {
      try {
        while (Console.In.ReadLine() != null) {}
      } catch {}
      PostThreadMessage(mainThread, WM_QUIT, UIntPtr.Zero, IntPtr.Zero);
    });
    stdinWatcher.IsBackground = true;
    stdinWatcher.Start();

    if (parentPid > 0) {
      Thread parentWatcher = new Thread(() => {
        try {
          using (Process p = Process.GetProcessById(parentPid)) {
            p.WaitForExit();
          }
        } catch {}
        PostThreadMessage(mainThread, WM_QUIT, UIntPtr.Zero, IntPtr.Zero);
      });
      parentWatcher.IsBackground = true;
      parentWatcher.Start();
    }

    Console.Out.WriteLine("{\\"event\\":\\"ready\\",\\"hotkey\\":\\"" + label + "\\",\\"threadId\\":" + mainThread + "}");
    Console.Out.Flush();

    MSG msg;
    while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {
      if (msg.message == WM_HOTKEY && msg.wParam.ToUInt64() == (ulong)hotkeyId) {
        long ts = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        Console.Out.WriteLine("{\\"event\\":\\"triggered\\",\\"hotkey\\":\\"" + label + "\\",\\"at\\":" + ts + "}");
        Console.Out.Flush();
      }
    }

    UnregisterHotKey(IntPtr.Zero, hotkeyId);
    return 0;
  }
}
"@
exit [DiveGlobalStop]::Run(__PARENT_PID__)
`

export class GlobalStopWatcher {
  #onTrigger
  #child = null
  #rl = null
  #ready = false
  #hotkey = null
  #threadId = null
  #pid = null
  #reason = 'not-started'
  #disposed = false
  #startPromise = null

  constructor({ onTrigger, enabled } = {}) {
    this.#onTrigger = typeof onTrigger === 'function' ? onTrigger : () => {}
    this.#enabled = enabled ?? (process.env.DIVE_DISABLE_GLOBAL_STOP !== '1')
  }

  #enabled

  status() {
    return {
      available: this.#ready && !this.#disposed,
      hotkey: this.#hotkey,
      pid: this.#pid,
      threadId: this.#threadId,
      reason: this.#ready ? 'ready' : this.#reason,
    }
  }

  start(timeoutMs = 8000) {
    if (this.#startPromise) return this.#startPromise
    this.#startPromise = this.#boot(timeoutMs)
    return this.#startPromise
  }

  async #boot(timeoutMs) {
    if (this.#disposed) {
      this.#reason = 'disposed'
      return this.status()
    }
    if (!this.#enabled) {
      this.#reason = 'disabled-by-config'
      return this.status()
    }
    if (process.platform !== 'win32') {
      this.#reason = 'unsupported-platform'
      return this.status()
    }
    const script = PS_WATCHER_SCRIPT.replace('__PARENT_PID__', String(process.pid))
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    return new Promise(resolve => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(this.status())
      }
      const timer = setTimeout(() => {
        this.#reason = 'startup-timeout'
        this.#killChild()
        finish()
      }, timeoutMs)
      timer.unref?.()

      try {
        const child = spawn(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-OutputFormat', 'Text', '-EncodedCommand', encoded],
          { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
        )
        this.#child = child
        this.#pid = child.pid ?? null
        child.unref?.()

        const rl = createInterface({ input: child.stdout })
        this.#rl = rl
        rl.on('line', line => {
          const trimmed = line.trim()
          if (!trimmed.startsWith('{')) return
          let msg
          try { msg = JSON.parse(trimmed) } catch { return }
          if (msg.event === 'ready') {
            this.#ready = true
            this.#hotkey = typeof msg.hotkey === 'string' ? msg.hotkey : 'Ctrl+Alt+Esc'
            this.#threadId = Number.isSafeInteger(msg.threadId) ? msg.threadId : null
            this.#reason = 'ready'
            finish()
          } else if (msg.event === 'failed') {
            this.#ready = false
            this.#reason = `register-failed-${msg.code ?? 'unknown'}`
            finish()
          } else if (msg.event === 'triggered' && !this.#disposed) {
            this.#onTrigger({
              source: 'global-hotkey',
              hotkey: msg.hotkey || this.#hotkey || 'Ctrl+Alt+Esc',
              at: Number.isSafeInteger(msg.at) ? msg.at : Date.now(),
            })
          }
        })

        child.on('error', err => {
          this.#ready = false
          this.#reason = `spawn-error:${err.code || 'unknown'}`
          finish()
        })
        child.on('exit', () => {
          const wasReady = this.#ready
          this.#ready = false
          this.#child = null
          this.#pid = null
          this.#threadId = null
          if (!settled) {
            this.#reason = 'exited-before-ready'
            finish()
          } else if (wasReady && !this.#disposed) {
            this.#reason = 'watcher-exited'
            this.#onTrigger({source:'watcher-exited',hotkey:null,at:Date.now()})
          }
        })
      } catch (err) {
        this.#reason = `spawn-throw:${err?.code || 'unknown'}`
        finish()
      }
    })
  }

  #killChild() {
    if (this.#rl) {
      this.#rl.close()
      this.#rl = null
    }
    if (this.#child) {
      try { this.#child.stdin?.end() } catch {}
      try {
        if (this.#child.exitCode === null) this.#child.kill()
      } catch {}
      this.#child = null
    }
    this.#pid = null
    this.#threadId = null
  }

  dispose() {
    this.#disposed = true
    this.#ready = false
    this.#reason = 'disposed'
    this.#killChild()
  }
}

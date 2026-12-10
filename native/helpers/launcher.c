/*
 * debrowser.com, beside Debrowser.exe: `debrowser` typed at a Windows prompt.
 *
 * Debrowser.exe is a windowed program, and a prompt does not wait for one:
 * with --terminal, the prompt would go on reading the keyboard under the
 * browser, so clicks reached the page and typing did not. This is a console
 * program, which the prompt does wait for, and cmd tries .COM before .EXE, so
 * `debrowser` in Debrowser's folder (or with it on PATH) runs this. It runs
 * Debrowser.exe with the same arguments and, for --terminal, waits for it;
 * anything else opens the desktop browser and returns at once, like
 * build/bin/debrowser.cmd.
 */
#include <windows.h>
#include <shellapi.h>
#include <wchar.h>

int wmain(void) {
  wchar_t exe[MAX_PATH + 8];
  DWORD n = GetModuleFileNameW(NULL, exe, MAX_PATH);
  wchar_t *dot = wcsrchr(exe, L'.');
  if (!n || n >= MAX_PATH || !dot) return 1;
  wcscpy(dot, L".exe");

  /* The arguments as typed: the command line after its first word. */
  const wchar_t *rest = GetCommandLineW();
  int quoted = 0;
  while (*rest && (quoted || (*rest != L' ' && *rest != L'\t'))) { if (*rest == L'"') quoted = !quoted; rest++; }

  int argc = 0, terminal = 0;
  wchar_t **argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  for (int i = 1; argv && i < argc; i++) if (_wcsicmp(argv[i], L"--terminal") == 0) terminal = 1;
  if (argv) LocalFree(argv);

  size_t len = wcslen(exe) + wcslen(rest) + 4;
  wchar_t *cmd = HeapAlloc(GetProcessHeap(), 0, len * sizeof(wchar_t));
  if (!cmd) return 1;
  swprintf(cmd, len, L"\"%ls\"%ls", exe, rest);

  /* Ctrl+C is the browser's to handle; this only waits. */
  if (terminal) SetConsoleCtrlHandler(NULL, TRUE);
  STARTUPINFOW si = { sizeof si };
  PROCESS_INFORMATION pi;
  if (!CreateProcessW(exe, cmd, NULL, NULL, FALSE, 0, NULL, NULL, &si, &pi)) return 1;
  DWORD code = 0;
  if (terminal) { WaitForSingleObject(pi.hProcess, INFINITE); GetExitCodeProcess(pi.hProcess, &code); }
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  return (int)code;
}

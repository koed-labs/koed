// Two fixed console entry points into the same packaged Electron runtime.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <algorithm>
#include <cstdio>
#include <memory>
#include <string>
#include <string_view>

namespace {
struct Handle {
  HANDLE value = nullptr;
  Handle() = default;
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
  ~Handle() { if (value) CloseHandle(value); }
};

#ifndef KOED_DESKTOP_CLI
bool letter(wchar_t c) {
  return (c >= L'A' && c <= L'Z') || (c >= L'a' && c <= L'z');
}

bool absoluteHome(const std::wstring& path) {
  if (path.size() < 3 || !letter(path[0]) || path[1] != L':' || path[2] != L'\\' ||
      path.find_first_of(L":*?\"<>|", 3) != std::wstring::npos) return false;
  for (wchar_t c : path) if (c < 32) return false;
  return true;
}

bool memoryTool(std::wstring_view tool) {
  constexpr std::wstring_view prefix = L"mcp__", suffix = L"__memory_answer";
  if (tool.size() <= prefix.size() + suffix.size() || tool.substr(0, prefix.size()) != prefix ||
      tool.substr(tool.size() - suffix.size()) != suffix) return false;
  tool.remove_prefix(prefix.size());
  tool.remove_suffix(suffix.size());
  for (wchar_t c : tool) {
    if (!letter(c) && !(c >= L'0' && c <= L'9') && c != L'_' && c != L'-') return false;
  }
  return true;
}

#endif

bool fileExists(const std::wstring& path) {
  const DWORD attributes = GetFileAttributesW(path.c_str());
  return attributes != INVALID_FILE_ATTRIBUTES && !(attributes & FILE_ATTRIBUTE_DIRECTORY);
}

// Preserve empty arguments and runs of backslashes before quotes and the closing delimiter.
std::wstring quote(std::wstring_view value) {
  std::wstring result = L"\"";
  size_t slashes = 0;
  for (const auto c : value) {
    if (c == L'\\') { ++slashes; continue; }
    result.append(c == L'"' ? 2 * slashes + 1 : slashes, L'\\');
    result += c;
    slashes = 0;
  }
  result.append(2 * slashes, L'\\');
  return result + L'"';
}

bool clearVariable(const wchar_t* name) {
  return SetEnvironmentVariableW(name, nullptr) || GetLastError() == ERROR_ENVVAR_NOT_FOUND;
}

bool inheritStream(DWORD stream, Handle& copy) {
  HANDLE source = GetStdHandle(stream);
  return source && source != INVALID_HANDLE_VALUE &&
         DuplicateHandle(GetCurrentProcess(), source, GetCurrentProcess(), &copy.value,
                         0, TRUE, DUPLICATE_SAME_ACCESS);
}

bool launch(const std::wstring& executable, std::wstring& command, HANDLE job, PROCESS_INFORMATION& child) {
  Handle input, output, error;
  if (!inheritStream(STD_INPUT_HANDLE, input) || !inheritStream(STD_OUTPUT_HANDLE, output) ||
      !inheritStream(STD_ERROR_HANDLE, error)) return false;
  HANDLE streams[] = {input.value, output.value, error.value};
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = input.value;
  startup.StartupInfo.hStdOutput = output.value;
  startup.StartupInfo.hStdError = error.value;

  SIZE_T bytes = 0;
  const DWORD count = job ? 2 : 1;
  InitializeProcThreadAttributeList(nullptr, count, 0, &bytes);
  if (!bytes) return false;
  auto storage = std::make_unique<BYTE[]>(bytes);
  startup.lpAttributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.get());
  if (!InitializeProcThreadAttributeList(startup.lpAttributeList, count, 0, &bytes)) return false;

  // Assign the job at creation so cancellation cannot orphan a newly started process.
  const bool started =
      (!job || UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                                         &job, sizeof(job), nullptr, nullptr)) &&
      UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                streams, sizeof(streams), nullptr, nullptr) &&
      CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, TRUE,
                     EXTENDED_STARTUPINFO_PRESENT, nullptr, nullptr, &startup.StartupInfo, &child);
  DeleteProcThreadAttributeList(startup.lpAttributeList);
  return started;
}

int fail(const char* reason) {
#ifdef KOED_DESKTOP_CLI
  std::fprintf(stderr, "Koed CLI: %s\n", reason);
#else
  std::fprintf(stderr, "Koed Capture Hook: %s\n", reason);
#endif
  return 1;
}
} // namespace

int wmain(int argc, wchar_t** argv) {
#ifdef KOED_DESKTOP_CLI
  constexpr std::wstring_view suffix = L"\\resources\\windows-native\\bin\\koed.exe";
#else
  const bool claude = argc == 7 && std::wstring_view(argv[5]) == L"--source" &&
                      std::wstring_view(argv[6]) == L"claude";
  const bool antigravity = (argc == 6 || argc == 7) &&
      (std::wstring_view(argv[5]) == L"--source=antigravity" ||
       std::wstring_view(argv[5]) == L"--source=antigravity-app") &&
      (argc == 6 || std::wstring_view(argv[6]) == L"--antigravity-recall");
  if ((argc != 5 && !claude && !antigravity) || std::wstring_view(argv[1]) != L"--koed-home" ||
      std::wstring_view(argv[3]) != L"--memory-tool" || !memoryTool(argv[4]))
    return fail("Invalid arguments.");
  std::wstring home = argv[2];
  std::replace(home.begin(), home.end(), L'/', L'\\');
  if (!absoluteHome(home)) return fail("Expected an absolute drive path for --koed-home.");

  constexpr std::wstring_view suffix = L"\\resources\\windows-native\\koed-capture-hook.exe";
#endif
  constexpr DWORD capacity = 32768;
  std::wstring app(capacity, L'\0');
  const DWORD length = GetModuleFileNameW(nullptr, app.data(), capacity);
  if (length >= capacity || length <= suffix.size()) return fail("Unexpected Desktop layout.");
  app.resize(length);
  std::replace(app.begin(), app.end(), L'/', L'\\');
  if (_wcsicmp(app.c_str() + length - suffix.size(), suffix.data()) != 0)
    return fail("Unexpected Desktop layout.");
  app.resize(length - suffix.size());
  const auto executable = app + L"\\Koed.exe";
  Handle job;
#ifdef KOED_DESKTOP_CLI
  const auto runner = app + L"\\resources\\app.asar.unpacked\\dist-electron\\koed-server\\node-entrypoint-runner.js";
  const auto entry = app + L"\\resources\\app.asar\\node_modules\\@koed-labs\\server\\dist\\desktop-cli-entrypoint.js";
  if (!fileExists(executable) || !fileExists(runner) || !fileExists(app + L"\\resources\\app.asar"))
    return fail("Missing Desktop runtime.");
  auto command = quote(executable) + L" " + quote(runner) + L" node-script " + quote(entry);
  for (int i = 1; i < argc; ++i) command += L" " + quote(argv[i]);
  // Only the verified Desktop entrypoint resolves the committed profile. The CLI
  // may start a detached supervisor, so it must not inherit the hook's kill job.
  if (!clearVariable(L"KOED_HOME") || !clearVariable(L"KOED_WINDOWS_DEV_PROFILE") ||
      !clearVariable(L"KOED_WINDOWS_DESKTOP_SLOT") ||
      !SetEnvironmentVariableW(L"KOED_WINDOWS_DESKTOP_CLI", L"1"))
    return fail("Cannot select Desktop profile.");
#else
  const auto script = app + L"\\resources\\koed-runtime\\mcp-server\\dist\\capture-hook.js";
  if (!fileExists(executable) || !fileExists(script)) return fail("Missing Desktop runtime.");
  auto command = quote(executable) + L" " + quote(script) + L" --koed-home " + quote(home) +
                 L" --memory-tool " + argv[4];
  if (claude) command += L" --source claude";
  if (antigravity) {
    command += L" ";
    command += argv[5];
    if (argc == 7) command += L" --antigravity-recall";
  }
  job.value = CreateJobObjectW(nullptr, nullptr);
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!job.value || !SetInformationJobObject(job.value, JobObjectExtendedLimitInformation,
                                             &limits, sizeof(limits)))
    return fail("Cannot create Capture Hook job.");
#endif
  if (!clearVariable(L"NODE_OPTIONS") || !clearVariable(L"NODE_PATH") ||
      !SetEnvironmentVariableW(L"ELECTRON_RUN_AS_NODE", L"1"))
    return fail("Cannot prepare Desktop runtime.");

  PROCESS_INFORMATION child{};
  if (!launch(executable, command, job.value, child)) return fail("Cannot start Desktop runtime.");
  CloseHandle(child.hThread);
  DWORD code = 0;
  const bool finished = WaitForSingleObject(child.hProcess, INFINITE) == WAIT_OBJECT_0 &&
                        GetExitCodeProcess(child.hProcess, &code);
  CloseHandle(child.hProcess);
  return finished ? static_cast<int>(code) : fail("Cannot obtain Desktop runtime exit code.");
}

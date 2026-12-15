// Held-root filesystem operations. Selection and artifact trust belong to the caller.
#define NAPI_VERSION 8
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winternl.h>
#include <aclapi.h>
#include <sddl.h>
#include <bcrypt.h>
#include <node_api.h>
#include <cwctype>
#include <memory>
#include <string>
#include <vector>
#ifndef KOED_DETACH_CLOSE
#define KOED_DETACH_CLOSE CloseHandle
#endif
struct NamespaceLockTracker { size_t children = 0; bool uncertain = false; };
struct Session {
  HANDLE directory = INVALID_HANDLE_VALUE;
  HANDLE lock = INVALID_HANDLE_VALUE;
  HANDLE parentLock = INVALID_HANDLE_VALUE;
  HANDLE manifest = INVALID_HANDLE_VALUE;
  HANDLE systemDirectory = INVALID_HANDLE_VALUE;
  HANDLE globalSystemDirectory = INVALID_HANDLE_VALUE;
  HANDLE globalSystemRoot = INVALID_HANDLE_VALUE;
  std::vector<HANDLE> ancestors;
  ULONGLONG volume = 0;
  std::string fileIdentity;
  std::string volumeGuid;
  bool namespaceDetached = false;
  std::shared_ptr<NamespaceLockTracker> namespaceTracker;
  bool trackedChild = false;
};
struct UniqueHandle {
  HANDLE value;
  explicit UniqueHandle(HANDLE handle) : value(handle) {}
  ~UniqueHandle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
  HANDLE release() { HANDLE result = value; value = INVALID_HANDLE_VALUE; return result; }
  UniqueHandle(const UniqueHandle&) = delete;
  UniqueHandle& operator=(const UniqueHandle&) = delete;
};
struct UniqueLocal {
  HLOCAL value;
  explicit UniqueLocal(HLOCAL memory) : value(memory) {}
  ~UniqueLocal() { if (value) LocalFree(value); }
  UniqueLocal(const UniqueLocal&) = delete;
  UniqueLocal& operator=(const UniqueLocal&) = delete;
};
static const napi_type_tag session_tag = { 0x6e004fa81ce932b7ULL, 0x927bfb37718cf025ULL };
static bool close_session(Session* s) {
  bool ok = true;
  auto release = [&](HANDLE& handle) {
    if (handle == INVALID_HANDLE_VALUE) return;
    if (!CloseHandle(handle)) ok = false;
    handle = INVALID_HANDLE_VALUE;
  };
  s->namespaceDetached = false;
  release(s->manifest);
  release(s->lock);
  release(s->parentLock);
  if (s->trackedChild && s->namespaceTracker) {
    if (s->namespaceTracker->children) s->namespaceTracker->children--; else s->namespaceTracker->uncertain = true;
    s->trackedChild = false;
  }
  release(s->directory);
  release(s->systemDirectory);
  release(s->globalSystemDirectory);
  release(s->globalSystemRoot);
  for (auto it = s->ancestors.rbegin(); it != s->ancestors.rend(); ++it) release(*it);
  s->ancestors.clear();
  if (!ok && s->namespaceTracker) s->namespaceTracker->uncertain = true;
  s->namespaceTracker.reset();
  return ok;
}
static void finalize(napi_env, void* data, void*) { auto s = static_cast<Session*>(data); close_session(s); delete s; }
static napi_value error(napi_env env, const char* message) { napi_throw_error(env, nullptr, message); return nullptr; }
static bool current_sid(std::vector<BYTE>& data, PSID& sid) {
  HANDLE token = nullptr; DWORD size = 0;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;
  UniqueHandle tokenHandle(token);
  GetTokenInformation(token, TokenUser, nullptr, 0, &size); data.resize(size);
  bool ok = size && GetTokenInformation(token, TokenUser, data.data(), size, &size);
  if (!ok) return false;
  sid = reinterpret_cast<TOKEN_USER*>(data.data())->User.Sid; return IsValidSid(sid);
}
static bool private_handle(HANDLE file, bool directory, bool allowInherited = false) {
  FILE_ATTRIBUTE_TAG_INFO tag{}; FILE_STANDARD_INFO standard{};
  if (GetFileType(file) != FILE_TYPE_DISK ||
      !GetFileInformationByHandleEx(file, FileAttributeTagInfo, &tag, sizeof(tag)) ||
      (tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) ||
      !GetFileInformationByHandleEx(file, FileStandardInfo, &standard, sizeof(standard)) ||
      !!standard.Directory != directory || standard.DeletePending || (!directory && standard.NumberOfLinks != 1)) return false;
  std::vector<BYTE> token; PSID user = nullptr, owner = nullptr; PACL dacl = nullptr; PSECURITY_DESCRIPTOR descriptor = nullptr;
  if (!current_sid(token, user)) return false;
  if (GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
      &owner, nullptr, &dacl, nullptr, &descriptor) != ERROR_SUCCESS || !descriptor) return false;
  UniqueLocal descriptorMemory(descriptor);
  SECURITY_DESCRIPTOR_CONTROL control = 0; DWORD revision = 0;
  bool ok = owner && EqualSid(owner, user) && dacl && dacl->AceCount &&
      GetSecurityDescriptorControl(descriptor, &control, &revision) &&
      ((control & SE_DACL_PROTECTED) || allowInherited);
  for (DWORD i = 0; ok && i < dacl->AceCount; i++) {
    void* raw = nullptr; if (!GetAce(dacl, i, &raw)) { ok = false; break; }
    auto header = static_cast<ACE_HEADER*>(raw);
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE ||
        ((header->AceFlags & INHERITED_ACE) && !allowInherited)) { ok = false; break; }
    auto ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
    if (!ace->Mask || !IsValidSid(&ace->SidStart) || !EqualSid(&ace->SidStart, user)) ok = false;
  }
  return ok;
}
static bool runtime_home_handle(HANDLE file, bool inheritedDirectory = false) {
  if (!private_handle(file, true, inheritedDirectory)) return false;
  std::vector<BYTE> token; PSID user = nullptr, owner = nullptr; PACL dacl = nullptr; PSECURITY_DESCRIPTOR descriptor = nullptr;
  if (!current_sid(token, user)) return false;
  DWORD status = GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
      &owner, nullptr, &dacl, nullptr, &descriptor);
  UniqueLocal descriptorMemory(descriptor);
  if (status != ERROR_SUCCESS || !descriptor || !owner || !EqualSid(owner, user) || !dacl || dacl->AceCount != 1) return false;
  void* raw = nullptr; if (!GetAce(dacl, 0, &raw)) return false;
  auto header = static_cast<ACE_HEADER*>(raw);
  const BYTE expectedFlags = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE | (inheritedDirectory ? INHERITED_ACE : 0);
  if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || header->AceFlags != expectedFlags) return false;
  auto ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
  return ace->Mask == FILE_ALL_ACCESS && IsValidSid(&ace->SidStart) && EqualSid(&ace->SidStart, user);
}
static bool trusted_ancestor(HANDLE file, bool root) {
  FILE_ATTRIBUTE_TAG_INFO tag{}; FILE_STANDARD_INFO standard{};
  if (GetFileType(file) != FILE_TYPE_DISK ||
      !GetFileInformationByHandleEx(file, FileAttributeTagInfo, &tag, sizeof(tag)) ||
      (tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) ||
      !GetFileInformationByHandleEx(file, FileStandardInfo, &standard, sizeof(standard)) ||
      !standard.Directory || standard.DeletePending) return false;
  std::vector<BYTE> token; PSID user = nullptr, owner = nullptr, installer = nullptr;
  PACL dacl = nullptr; PSECURITY_DESCRIPTOR descriptor = nullptr;
  if (!current_sid(token, user) || !ConvertStringSidToSidW(L"S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464", &installer)) return false;
  UniqueLocal installerMemory(installer);
  DWORD status = GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
      &owner, nullptr, &dacl, nullptr, &descriptor);
  UniqueLocal descriptorMemory(descriptor);
  auto trusted = [&](PSID sid) {
    return sid && IsValidSid(sid) && (EqualSid(sid, user) || IsWellKnownSid(sid, WinLocalSystemSid) ||
      IsWellKnownSid(sid, WinBuiltinAdministratorsSid) || EqualSid(sid, installer));
  };
  if (status != ERROR_SUCCESS || !descriptor || !trusted(owner) || !dacl || !dacl->AceCount) return false;
  const BYTE validFlags = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE | NO_PROPAGATE_INHERIT_ACE | INHERIT_ONLY_ACE | INHERITED_ACE;
  for (DWORD i = 0; i < dacl->AceCount; i++) {
    void* raw = nullptr; if (!GetAce(dacl, i, &raw)) return false;
    auto header = static_cast<ACE_HEADER*>(raw);
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || (header->AceFlags & ~validFlags)) return false;
    auto ace = static_cast<ACCESS_ALLOWED_ACE*>(raw); PSID sid = &ace->SidStart;
    if (!ace->Mask || !IsValidSid(sid)) return false;
    if (header->AceFlags & INHERIT_ONLY_ACE) continue;
    const DWORD allowed = 0xA01200A9u | (root ? 4u : 0u);
    if (!trusted(sid) && (ace->Mask & ~allowed)) return false;
  }
  return true;
}
static bool volume_id(HANDLE file, ULONGLONG& value) {
  FILE_ID_INFO id{};
  if (!GetFileInformationByHandleEx(file, FileIdInfo, &id, sizeof(id))) return false;
  value = id.VolumeSerialNumber; return true;
}
static bool ntfs(HANDLE root) {
  wchar_t filesystem[32]{}; DWORD serial = 0, maximum = 0, flags = 0;
  return GetVolumeInformationByHandleW(root, nullptr, 0, &serial, &maximum, &flags, filesystem, 32) &&
      _wcsicmp(filesystem, L"NTFS") == 0;
}
static bool capture_identity(HANDLE file, std::string& volumeGuid, std::string& fileIdentity) {
  FILE_ID_INFO id{};
  if (!GetFileInformationByHandleEx(file, FileIdInfo, &id, sizeof(id))) return false;
  std::vector<wchar_t> path(32768);
  DWORD length = GetFinalPathNameByHandleW(file, path.data(), static_cast<DWORD>(path.size()), VOLUME_NAME_GUID);
  const std::wstring prefix = L"\\\\?\\Volume{";
  if (!length || length >= path.size()) return false;
  std::wstring value(path.data(), length);
  if (value.size() < prefix.size() + 38 || value.compare(0, prefix.size(), prefix) != 0 ||
      value[prefix.size() + 36] != L'}' || value[prefix.size() + 37] != L'\\') return false;
  volumeGuid.clear();
  for (size_t i = 0; i < 36; i++) {
    wchar_t c = value[prefix.size() + i];
    if (i == 8 || i == 13 || i == 18 || i == 23) { if (c != L'-') return false; }
    else if (!((c >= L'0' && c <= L'9') || (c >= L'a' && c <= L'f') || (c >= L'A' && c <= L'F'))) return false;
    volumeGuid.push_back(static_cast<char>(towlower(c)));
  }
  static const char hex[] = "0123456789abcdef";
  fileIdentity.clear();
  for (int shift = 60; shift >= 0; shift -= 4) fileIdentity.push_back(hex[(id.VolumeSerialNumber >> shift) & 15]);
  fileIdentity.push_back(':');
  for (BYTE c : id.FileId.Identifier) { fileIdentity.push_back(hex[c >> 4]); fileIdentity.push_back(hex[c & 15]); }
  return true;
}
static bool same_identity(HANDLE left, HANDLE right) {
  std::string leftVolume, leftId, rightVolume, rightId;
  return capture_identity(left, leftVolume, leftId) && capture_identity(right, rightVolume, rightId) &&
    leftVolume == rightVolume && leftId == rightId;
}
static bool verified_chain(Session* s) {
  if (!s || s->directory == INVALID_HANDLE_VALUE || s->systemDirectory == INVALID_HANDLE_VALUE ||
      s->globalSystemDirectory == INVALID_HANDLE_VALUE || s->globalSystemRoot == INVALID_HANDLE_VALUE || s->ancestors.empty()) return false;
  if (s->parentLock != INVALID_HANDLE_VALUE && !private_handle(s->parentLock, false)) return false;
  for (size_t i = 0; i < s->ancestors.size(); i++) {
    ULONGLONG volume = 0;
    if (!trusted_ancestor(s->ancestors[i], i == 0) || !volume_id(s->ancestors[i], volume) || volume != s->volume) return false;
  }
  ULONGLONG systemVolume = 0;
  if (!trusted_ancestor(s->systemDirectory, false) || !volume_id(s->systemDirectory, systemVolume) || systemVolume != s->volume) return false;
  if (!trusted_ancestor(s->globalSystemDirectory, false) || !trusted_ancestor(s->globalSystemRoot, true) ||
      !ntfs(s->globalSystemRoot) || !same_identity(s->ancestors[0], s->globalSystemRoot) ||
      !same_identity(s->systemDirectory, s->globalSystemDirectory)) return false;
  ULONGLONG volume = 0;
  return ntfs(s->ancestors[0]) && private_handle(s->directory, true) && volume_id(s->directory, volume) && volume == s->volume;
}
static Session* argument(napi_env env, napi_callback_info info, size_t expected, napi_value* args) {
  size_t count = expected;
  if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || count != expected) { error(env, "Invalid arguments."); return nullptr; }
  bool tagged = false;
  if (napi_check_object_type_tag(env, args[0], &session_tag, &tagged) != napi_ok || !tagged) { error(env, "Invalid session."); return nullptr; }
  void* value = nullptr;
  if (napi_get_value_external(env, args[0], &value) != napi_ok || !value) { error(env, "Invalid session."); return nullptr; }
  return static_cast<Session*>(value);
}
using NtCreateFileFn = NTSTATUS (NTAPI *)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK, PLARGE_INTEGER, ULONG, ULONG, ULONG, ULONG, PVOID, ULONG);
static bool secure_descriptor(PSECURITY_DESCRIPTOR& sd, bool inheritable = false);
static NTSTATUS relative_directory(HANDLE parent, const std::wstring& name, HANDLE& result, bool create = false, bool inheritable = false) {
  PSECURITY_DESCRIPTOR sd = nullptr;
  if (create && !secure_descriptor(sd, inheritable)) return -1;
  UniqueLocal descriptorMemory(sd);
  UNICODE_STRING unicode{}; unicode.Buffer = const_cast<PWSTR>(name.c_str());
  unicode.Length = static_cast<USHORT>(name.size() * sizeof(wchar_t)); unicode.MaximumLength = unicode.Length;
  OBJECT_ATTRIBUTES attrs{}; attrs.Length = sizeof(attrs); attrs.RootDirectory = parent;
  attrs.ObjectName = &unicode; attrs.Attributes = 0x40 | 0x1000; attrs.SecurityDescriptor = sd;
  auto ntCreate = reinterpret_cast<NtCreateFileFn>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtCreateFile"));
  IO_STATUS_BLOCK status{}; result = INVALID_HANDLE_VALUE;
  NTSTATUS response = ntCreate ? ntCreate(&result, 0x00120081u, &attrs, &status, nullptr, 0, 3, create ? 2 : 1, 0x00200021, nullptr, 0) : -1;
  if (response == 0 && status.Information != (create ? 2u : 1u)) {
    if (result != INVALID_HANDLE_VALUE && result != nullptr) CloseHandle(result);
    result = INVALID_HANDLE_VALUE; return static_cast<NTSTATUS>(0xC0000001L);
  }
  return response;
}
enum class RootOperation { Open, Create, Probe };
static napi_value open_path(napi_env env, napi_value pathValue, RootOperation operation) {
  const bool bootstrap = operation == RootOperation::Create;
  const bool probe = operation == RootOperation::Probe;
  size_t length = 0;
  if (napi_get_value_string_utf16(env, pathValue, nullptr, 0, &length) != napi_ok || !length || length > 32760) return error(env, "Invalid path.");
  std::vector<char16_t> path(length + 1);
  if (napi_get_value_string_utf16(env, pathValue, path.data(), path.size(), &length) != napi_ok) return error(env, "Invalid path.");
  if (length < 4 || !iswalpha(path[0]) || path[1] != u':' || path[2] != u'\\') return error(env, "Invalid path.");
  for (size_t i = 0; i < length; i++) if (!path[i] || path[i] == u'/') return error(env, "Invalid path.");
  wchar_t windows[MAX_PATH]{}; UINT windowsLength = GetSystemWindowsDirectoryW(windows, MAX_PATH);
  if (windowsLength < 3 || windowsLength >= MAX_PATH || windows[1] != L':' || towupper(windows[0]) != towupper(path[0])) return error(env, "Unsupported system volume.");
  std::wstring rootPath(reinterpret_cast<const wchar_t*>(path.data()), 3);
  if (GetDriveTypeW(rootPath.c_str()) != DRIVE_FIXED) return error(env, "Unsupported system volume.");
  HANDLE handle = CreateFileW(rootPath.c_str(), READ_CONTROL | FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (handle == INVALID_HANDLE_VALUE) return error(env, "Volume root open failed.");
  UniqueHandle rootHandle(handle);
  if (!trusted_ancestor(handle, true) || !ntfs(handle)) return error(env, "Volume root is unverified.");
  auto cleanup = [](Session* session) { close_session(session); delete session; };
  std::unique_ptr<Session, decltype(cleanup)> owner(new Session(), cleanup);
  if (!volume_id(handle, owner->volume)) return error(env, "Volume identity unavailable.");
  owner->ancestors.push_back(handle); rootHandle.release();
  std::wstring systemComponent(windows + 3, windowsLength - 3);
  if (systemComponent.empty() || systemComponent.size() > 120 || systemComponent.find_first_of(L"\\/:*?\"<>|") != std::wstring::npos)
    return error(env, "Unsupported system directory.");
  HANDLE systemHandle;
  if (relative_directory(handle, systemComponent, systemHandle) != 0) return error(env, "System directory open failed.");
  UniqueHandle systemOwner(systemHandle); ULONGLONG systemVolume = 0;
  if (!trusted_ancestor(systemHandle, false) || !volume_id(systemHandle, systemVolume) || systemVolume != owner->volume)
    return error(env, "System directory is unverified.");
  owner->systemDirectory = systemOwner.release();
  HANDLE globalSystem = CreateFileW(L"\\\\?\\GLOBALROOT\\SystemRoot", READ_CONTROL | FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (globalSystem == INVALID_HANDLE_VALUE) return error(env, "Global system directory open failed.");
  UniqueHandle globalSystemOwner(globalSystem);
  if (!trusted_ancestor(globalSystem, false) || !ntfs(globalSystem) || !same_identity(systemHandle, globalSystem))
    return error(env, "Global system directory mismatch.");
  std::vector<wchar_t> ntName(32768);
  DWORD ntLength = GetFinalPathNameByHandleW(globalSystem, ntName.data(), static_cast<DWORD>(ntName.size()), VOLUME_NAME_NT);
  const std::wstring devicePrefix = L"\\Device\\HarddiskVolume";
  if (!ntLength || ntLength >= ntName.size()) return error(env, "Unsupported system device.");
  std::wstring ntPath(ntName.data(), ntLength);
  if (ntPath.size() <= devicePrefix.size() || _wcsnicmp(ntPath.c_str(), devicePrefix.c_str(), devicePrefix.size()) != 0)
    return error(env, "Unsupported system device.");
  size_t endDevice = devicePrefix.size();
  while (endDevice < ntPath.size() && ntPath[endDevice] >= L'0' && ntPath[endDevice] <= L'9') endDevice++;
  if (endDevice == devicePrefix.size() || endDevice >= ntPath.size() || ntPath[endDevice] != L'\\')
    return error(env, "Unsupported system device.");
  std::wstring globalRootPath = L"\\\\?\\GLOBALROOT" + ntPath.substr(0, endDevice + 1);
  HANDLE globalRoot = CreateFileW(globalRootPath.c_str(), READ_CONTROL | FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (globalRoot == INVALID_HANDLE_VALUE) return error(env, "Global system root open failed.");
  UniqueHandle globalRootOwner(globalRoot);
  if (!trusted_ancestor(globalRoot, true) || !ntfs(globalRoot) || !same_identity(handle, globalRoot))
    return error(env, "Global system root mismatch.");
  owner->globalSystemDirectory = globalSystemOwner.release();
  owner->globalSystemRoot = globalRootOwner.release();
  std::wstring full(reinterpret_cast<const wchar_t*>(path.data()), length);
  if ((bootstrap || probe) && full.find(L'\\', 3) != std::wstring::npos) return error(env, "Bootstrap requires a direct system-volume child.");
  size_t begin = 3;
  while (begin < full.size()) {
    size_t end = full.find(L'\\', begin); if (end == std::wstring::npos) end = full.size();
    std::wstring component = full.substr(begin, end - begin);
    if (component.empty() || component.size() > 120 || component == L"." || component == L".." ||
        component.back() == L'.' || component.back() == L' ' || component.find_first_of(L":*?\"<>|") != std::wstring::npos)
      return error(env, "Invalid path component.");
    bool last = end == full.size(); HANDLE next;
    const NTSTATUS status = relative_directory(owner->ancestors.back(), component, next, bootstrap && last);
    // Only an absent direct child of the verified volume is a first launch.
    if (probe && last && status == static_cast<NTSTATUS>(0xC0000034L)) {
      napi_value absent;
      if (napi_get_boolean(env, true, &absent) != napi_ok) return error(env, "Root status unavailable.");
      return absent;
    }
    if (status != 0) return error(env, bootstrap && last ? "Exclusive root creation failed; any uncertain object must be preserved." : "Directory component open failed.");
    UniqueHandle nextHandle(next); ULONGLONG volume = 0;
    if (!volume_id(next, volume) || volume != owner->volume ||
        !(last ? private_handle(next, true) : trusted_ancestor(next, false))) return error(env, bootstrap && last ? "Created root is unverified; preserve it for inspection." : "Directory component is unverified.");
    if (last) owner->directory = nextHandle.release();
    else { owner->ancestors.push_back(next); nextHandle.release(); }
    begin = end + 1;
  }
  if (!verified_chain(owner.get())) return error(env, bootstrap ? "Created root chain is unverified; preserve it for inspection." : "Directory chain is unverified.");
  if (!capture_identity(owner->directory, owner->volumeGuid, owner->fileIdentity)) return error(env, bootstrap ? "Created root identity unavailable; preserve it for inspection." : "Directory identity unavailable.");
  Session* s = owner.get(); napi_value result;
  if (probe) {
    if (napi_get_boolean(env, false, &result) != napi_ok) return error(env, "Root status unavailable.");
    return result;
  }
  if (napi_create_external(env, s, finalize, nullptr, &result) != napi_ok) return error(env, bootstrap ? "Session creation failed; preserve the created root." : "Session creation failed.");
  owner.release();
  if (napi_type_tag_object(env, result, &session_tag) != napi_ok) { close_session(s); return error(env, bootstrap ? "Session tagging failed; preserve the created root." : "Session tagging failed."); }
  return result;
}
using NtSetInformationFileFn = NTSTATUS (NTAPI *)(HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, ULONG);
static bool secure_descriptor(PSECURITY_DESCRIPTOR& sd, bool inheritable) {
  std::vector<BYTE> token; PSID user = nullptr; LPWSTR sid = nullptr;
  if (!current_sid(token, user) || !ConvertSidToStringSidW(user, &sid)) return false;
  UniqueLocal sidMemory(sid); std::wstring sddl = L"O:"; sddl += sid; sddl += inheritable ? L"D:P(A;OICI;FA;;;" : L"D:P(A;;FA;;;"; sddl += sid; sddl += L")";
  return !!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &sd, nullptr);
}
static NTSTATUS relative_file(Session* s, const std::wstring& name, ULONG disposition, ACCESS_MASK access, HANDLE& file, ULONG share = 3, bool deleteOnClose = false) {
  PSECURITY_DESCRIPTOR sd = nullptr;
  if (disposition == 2 && !secure_descriptor(sd)) return -1;
  UniqueLocal descriptorMemory(sd);
  UNICODE_STRING unicode{}; unicode.Buffer = const_cast<PWSTR>(name.c_str());
  unicode.Length = static_cast<USHORT>(name.size() * sizeof(wchar_t)); unicode.MaximumLength = unicode.Length;
  OBJECT_ATTRIBUTES attrs{}; attrs.Length = sizeof(attrs); attrs.RootDirectory = s->directory;
  attrs.ObjectName = &unicode; attrs.Attributes = 0x40 | 0x1000; attrs.SecurityDescriptor = sd;
  auto create = reinterpret_cast<NtCreateFileFn>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtCreateFile"));
  IO_STATUS_BLOCK status{}; file = INVALID_HANDLE_VALUE;
  ULONG options = 0x00200060 | (deleteOnClose ? FILE_DELETE_ON_CLOSE : 0);
  NTSTATUS result = create ? create(&file, access, &attrs, &status, nullptr, 0, share, disposition, options, nullptr, 0) : -1;
  if (result == 0 && ((disposition == 1 && status.Information != 1) || (disposition == 2 && status.Information != 2))) {
    if (file != INVALID_HANDLE_VALUE && file != nullptr) CloseHandle(file);
    file = INVALID_HANDLE_VALUE; return static_cast<NTSTATUS>(0xC0000001L);
  }
  return result;
}
static bool locked(Session* s) {
  std::string volume, id;
  return s && s->lock != INVALID_HANDLE_VALUE && private_handle(s->lock, false) && verified_chain(s) &&
      capture_identity(s->directory, volume, id) && volume == s->volumeGuid && id == s->fileIdentity;
}
static bool duplicate_handle(HANDLE source, HANDLE& target) {
  target = INVALID_HANDLE_VALUE;
  return !!DuplicateHandle(GetCurrentProcess(), source, GetCurrentProcess(), &target, 0, FALSE, DUPLICATE_SAME_ACCESS);
}
// Validate the three distinct handles before changing their shared lifetime.
static bool group_sessions(napi_env env, napi_callback_info info, Session*& parent, Session*& first, Session*& second) {
  size_t count = 3; napi_value args[3]; Session* values[3]{};
  if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || count != 3) return false;
  for (size_t i = 0; i < 3; i++) {
    bool tagged = false; void* raw = nullptr;
    if (napi_check_object_type_tag(env, args[i], &session_tag, &tagged) != napi_ok || !tagged ||
        napi_get_value_external(env, args[i], &raw) != napi_ok || !raw) return false;
    values[i] = static_cast<Session*>(raw);
  }
  if (values[0] == values[1] || values[0] == values[2] || values[1] == values[2]) return false;
  parent = values[0]; first = values[1]; second = values[2]; return true;
}
static bool captured_session(Session* s) {
  std::string volume, id;
  return verified_chain(s) && capture_identity(s->directory, volume, id) &&
      volume == s->volumeGuid && id == s->fileIdentity;
}
static bool namespace_group_valid(Session* parent, Session* first, Session* second, bool detached) {
  if (!parent || !first || !second || parent->parentLock != INVALID_HANDLE_VALUE ||
      parent->manifest == INVALID_HANDLE_VALUE || !private_handle(parent->manifest, false) ||
      !captured_session(parent) || !captured_session(first) || !captured_session(second) ||
      first->ancestors.empty() || second->ancestors.empty() ||
      !same_identity(first->ancestors.back(), parent->directory) ||
      !same_identity(second->ancestors.back(), parent->directory) ||
      same_identity(first->directory, second->directory) ||
      !runtime_home_handle(first->directory) || !private_handle(second->directory, true) ||
      first->lock != INVALID_HANDLE_VALUE || second->lock != INVALID_HANDLE_VALUE || !parent->namespaceTracker ||
      parent->namespaceTracker->uncertain || first->namespaceTracker != parent->namespaceTracker ||
      second->namespaceTracker != parent->namespaceTracker) return false;
  if (detached) return parent->namespaceDetached && first->namespaceDetached && second->namespaceDetached &&
      parent->namespaceTracker->children == 0 && !first->trackedChild && !second->trackedChild &&
      parent->lock == INVALID_HANDLE_VALUE && first->parentLock == INVALID_HANDLE_VALUE && second->parentLock == INVALID_HANDLE_VALUE;
  return !parent->namespaceDetached && !first->namespaceDetached && !second->namespaceDetached &&
      parent->namespaceTracker->children == 2 && first->trackedChild && second->trackedChild &&
      locked(parent) && first->parentLock != INVALID_HANDLE_VALUE && second->parentLock != INVALID_HANDLE_VALUE &&
      same_identity(first->parentLock, parent->lock) && same_identity(second->parentLock, parent->lock);
}
static napi_value detach_namespace(napi_env env, napi_callback_info info) {
  Session *parent, *first, *second;
  if (!group_sessions(env, info, parent, first, second) || !namespace_group_valid(parent, first, second, false))
    return error(env, "Namespace group is unverified.");
  try {
    auto release = [](HANDLE& handle) { if (!KOED_DETACH_CLOSE(handle)) return false; handle = INVALID_HANDLE_VALUE; return true; };
    auto releaseChild = [&](Session* child) {
      if (!release(child->parentLock)) return false;
      child->trackedChild = false; parent->namespaceTracker->children--; return true;
    };
    if (!releaseChild(first) || !releaseChild(second) || !release(parent->lock)) {
      close_session(first); close_session(second); close_session(parent);
      return error(env, "Namespace detach failed; all sessions were faulted.");
    }
    parent->namespaceDetached = first->namespaceDetached = second->namespaceDetached = true;
    if (!namespace_group_valid(parent, first, second, true)) {
      close_session(first); close_session(second); close_session(parent);
      return error(env, "Detached namespace is unverified; all sessions were faulted.");
    }
    napi_value result; if (napi_get_undefined(env, &result) != napi_ok) {
      close_session(first); close_session(second); close_session(parent);
      return error(env, "Namespace detach result failed; all sessions were faulted.");
    }
    return result;
  } catch (...) {
    close_session(first); close_session(second); close_session(parent);
    return error(env, "Namespace detach threw; all sessions were faulted.");
  }
}
static napi_value revalidate_detached_namespace(napi_env env, napi_callback_info info) {
  Session *parent, *first, *second;
  if (!group_sessions(env, info, parent, first, second) || !namespace_group_valid(parent, first, second, true))
    return error(env, "Detached namespace is unverified.");
  napi_value result; if (napi_get_boolean(env, true, &result) != napi_ok) return error(env, "Namespace result failed."); return result;
}
static bool child_name(napi_env env, napi_value value, std::wstring& name) {
  size_t length = 0;
  if (napi_get_value_string_utf16(env, value, nullptr, 0, &length) != napi_ok || !length || length > 120) return false;
  std::vector<char16_t> data(length + 1);
  if (napi_get_value_string_utf16(env, value, data.data(), data.size(), &length) != napi_ok) return false;
  name.assign(reinterpret_cast<wchar_t*>(data.data()), length);
  if (name == L"." || name == L".." || name.back() == L'.' || name.back() == L' ' || name.find_first_of(L"\\/:*?\"<>|") != std::wstring::npos) return false;
  return name.find(L'\0') == std::wstring::npos;
}
static napi_value probe_child_absent(napi_env env, napi_callback_info info) {
  napi_value args[2]; Session* parent = argument(env, info, 2, args); if (!parent) return nullptr;
  std::wstring name; std::string volume, id;
  if (!child_name(env, args[1], name) || !locked(parent) || parent->parentLock != INVALID_HANDLE_VALUE ||
      !capture_identity(parent->directory, volume, id) || volume != parent->volumeGuid || id != parent->fileIdentity)
    return error(env, "Invalid held-parent probe.");
  HANDLE child; NTSTATUS status = relative_directory(parent->directory, name, child, false);
  bool absent = status == static_cast<NTSTATUS>(0xC0000034L);
  if (!absent) {
    if (status != 0) return error(env, "Child status is unverified.");
    UniqueHandle held(child); ULONGLONG childVolume = 0;
    if (!private_handle(child, true) || !volume_id(child, childVolume) || childVolume != parent->volume)
      return error(env, "Child is unverified.");
  }
  std::string currentVolume, currentId;
  if (!locked(parent) || !capture_identity(parent->directory, currentVolume, currentId) ||
      currentVolume != volume || currentId != id) return error(env, "Held parent is unverified.");
  napi_value result; if (napi_get_boolean(env, absent, &result) != napi_ok) return error(env, "Probe result failed.");
  return result;
}
static napi_value child_impl(napi_env env, napi_callback_info info, bool create, bool runtimeHome = false, bool stateDirectory = false) {
  napi_value args[2]; Session* parent = argument(env, info, 2, args); if (!parent) return nullptr;
  std::wstring name; std::string volume, id;
  if (!child_name(env, args[1], name) || !locked(parent) || parent->parentLock != INVALID_HANDLE_VALUE ||
      !capture_identity(parent->directory, volume, id)) return error(env, "Invalid held-parent request.");
  if (stateDirectory && name != L"secrets" && name != L"config") return error(env, "Invalid state directory.");
  HANDLE child; NTSTATUS status = relative_directory(parent->directory, name, child, create, runtimeHome);
  if (status != 0) return error(env, create ? "Exclusive child creation failed; any uncertain object must be preserved." : "Child open failed.");
  UniqueHandle childHandle(child); ULONGLONG childVolume = 0;
  if (!(runtimeHome ? runtime_home_handle(child) : private_handle(child, true)) || !volume_id(child, childVolume) || childVolume != parent->volume)
    return error(env, create ? "Created child is unverified; preserve it for inspection." : "Child is unverified.");
  auto cleanup = [](Session* session) { close_session(session); delete session; };
  std::unique_ptr<Session, decltype(cleanup)> owner(new Session(), cleanup);
  owner->volume = parent->volume;
  for (HANDLE ancestor : parent->ancestors) {
    HANDLE copy; if (!duplicate_handle(ancestor, copy)) return error(env, "Parent handle duplication failed; preserve any created child.");
    UniqueHandle held(copy); owner->ancestors.push_back(copy); held.release();
  }
  HANDLE parentCopy;
  if (!duplicate_handle(parent->directory, parentCopy)) return error(env, "Parent handle duplication failed; preserve any created child.");
  UniqueHandle parentHeld(parentCopy); owner->ancestors.push_back(parentCopy); parentHeld.release();
  if (!duplicate_handle(parent->systemDirectory, owner->systemDirectory) ||
      !duplicate_handle(parent->globalSystemDirectory, owner->globalSystemDirectory) ||
      !duplicate_handle(parent->globalSystemRoot, owner->globalSystemRoot) ||
      !duplicate_handle(parent->lock, owner->parentLock)) return error(env, "Parent handle duplication failed; preserve any created child.");
  if (!parent->namespaceTracker || parent->namespaceTracker->uncertain) return error(env, "Parent lock tracking is unavailable.");
  owner->namespaceTracker = parent->namespaceTracker; owner->namespaceTracker->children++; owner->trackedChild = true;
  owner->directory = childHandle.release();
  // State and key can live in different directories. Retain the same home
  // transaction lock in both children rather than acquiring nested locks.
  if (stateDirectory && !duplicate_handle(parent->lock, owner->lock))
    return error(env, "State transaction lock duplication failed.");
  std::string currentVolume, currentId;
  if (!verified_chain(owner.get()) || !capture_identity(owner->directory, owner->volumeGuid, owner->fileIdentity) ||
      !locked(parent) || !capture_identity(parent->directory, currentVolume, currentId) || volume != currentVolume || id != currentId)
    return error(env, "Child chain is unverified; preserve any created child.");
  Session* resultSession = owner.get(); napi_value result;
  if (napi_create_external(env, resultSession, finalize, nullptr, &result) != napi_ok) return error(env, "Child session creation failed; preserve any created child.");
  owner.release();
  if (napi_type_tag_object(env, result, &session_tag) != napi_ok) { close_session(resultSession); return error(env, "Child session tagging failed; preserve any created child."); }
  return result;
}
static napi_value open_child(napi_env env, napi_callback_info info) { return child_impl(env, info, false); }
static napi_value open_state_directory(napi_env env, napi_callback_info info) { return child_impl(env, info, false, false, true); }
static napi_value create_state_directory(napi_env env, napi_callback_info info) { return child_impl(env, info, true, false, true); }
static napi_value create_child(napi_env env, napi_callback_info info) { return child_impl(env, info, true); }
static napi_value create_runtime_home(napi_env env, napi_callback_info info) { return child_impl(env, info, true, true); }
static napi_value revalidate_runtime_home(napi_env env, napi_callback_info info) {
  napi_value args[1]; Session* s = argument(env, info, 1, args); if (!s) return nullptr;
  if (!verified_chain(s) || !runtime_home_handle(s->directory)) return error(env, "Runtime home ACL is unverified.");
  napi_value result; if (napi_get_boolean(env, true, &result) != napi_ok) return error(env, "Runtime home validation failed."); return result;
}
static napi_value hold_manifest(napi_env env, napi_callback_info info) {
  napi_value args[1]; Session* s = argument(env, info, 1, args); if (!s) return nullptr;
  if (!locked(s) || s->manifest != INVALID_HANDLE_VALUE) return error(env, "Invalid manifest request.");
  HANDLE file; NTSTATUS status = relative_file(s, L"installation.json", 1, 0x00120081, file, FILE_SHARE_READ);
  if (status != 0) return error(env, "Manifest open failed.");
  UniqueHandle held(file);
  if (!private_handle(file, false) || !locked(s)) return error(env, "Manifest is unverified.");
  s->manifest = held.release(); napi_value result;
  if (napi_get_undefined(env, &result) != napi_ok) return error(env, "Manifest result failed."); return result;
}
static bool read_held_manifest_bytes(Session* s, std::vector<BYTE>& bytes) {
  if (s->manifest == INVALID_HANDLE_VALUE || !private_handle(s->manifest, false)) return false;
  LARGE_INTEGER size{}, offset{};
  if (!GetFileSizeEx(s->manifest, &size) || size.QuadPart < 0 || size.QuadPart > 2048 ||
      !SetFilePointerEx(s->manifest, offset, nullptr, FILE_BEGIN)) return false;
  bytes.resize(static_cast<size_t>(size.QuadPart)); DWORD count = 0; size_t done = 0;
  while (done < bytes.size()) {
    if (!ReadFile(s->manifest, bytes.data() + done, static_cast<DWORD>(bytes.size() - done), &count, nullptr) || !count) return false;
    done += count;
  }
  BYTE extra = 0;
  return ReadFile(s->manifest, &extra, 1, &count, nullptr) && !count && private_handle(s->manifest, false);
}
static napi_value read_manifest(napi_env env, napi_callback_info info) {
  napi_value args[1]; Session* s = argument(env, info, 1, args); if (!s) return nullptr;
  std::vector<BYTE> bytes;
  if (!locked(s) || !read_held_manifest_bytes(s, bytes) || !locked(s)) return error(env, "Held manifest is unverified.");
  napi_value result; if (napi_create_buffer_copy(env, bytes.size(), bytes.data(), nullptr, &result) != napi_ok) return error(env, "Manifest result failed."); return result;
}
static napi_value read_detached_manifest(napi_env env, napi_callback_info info) {
  Session *parent, *first, *second; std::vector<BYTE> bytes;
  if (!group_sessions(env, info, parent, first, second) || !namespace_group_valid(parent, first, second, true) ||
      !read_held_manifest_bytes(parent, bytes) || !namespace_group_valid(parent, first, second, true))
    return error(env, "Detached manifest is unverified.");
  napi_value result; if (napi_create_buffer_copy(env, bytes.size(), bytes.data(), nullptr, &result) != napi_ok) return error(env, "Manifest result failed."); return result;
}
static bool file_name(napi_env env, napi_value value, std::wstring& out) {
  size_t length = 0;
  if (napi_get_value_string_utf16(env, value, nullptr, 0, &length) != napi_ok || !length || length > 120) return false;
  std::vector<char16_t> data(length + 1);
  if (napi_get_value_string_utf16(env, value, data.data(), data.size(), &length) != napi_ok) return false;
  out.assign(reinterpret_cast<wchar_t*>(data.data()), length);
  return out == L"pds-secrets.json" || out == L"pds-secret-store.key" ||
      out == L"v1-state.json" || out == L"v1-state.key" ||
      out == L"managed-conversation-drafts.json" || out == L"managed-conversation-drafts.key" ||
      out == L"upstream-credentials.json" || out == L"local-secret-store.key" ||
      out == L"local-service-secrets.json" ||
      out == L"device-identity.json" || out == L"device-proof.dpapi" ||
      out == L"pds-key.dpapi" || out == L"binding.json" || out == L"installation.json";
}
static napi_value lock_impl(napi_env env, napi_callback_info info, bool existing) {
  napi_value args[1]; Session* s = argument(env, info, 1, args); if (!s) return nullptr;
  if (s->directory == INVALID_HANDLE_VALUE || s->lock != INVALID_HANDLE_VALUE || s->namespaceDetached || !verified_chain(s)) return error(env, "Invalid lock request.");
  HANDLE file; NTSTATUS result = relative_file(s, L"state.lock", existing ? 1 : 2, 0x00120083, file);
  if (result != 0) return error(env, "Lock file open failed.");
  UniqueHandle lockHandle(file);
  if (!private_handle(file, false)) return error(env, "Lock file is unverified.");
  OVERLAPPED overlapped{};
  if (!LockFileEx(file, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &overlapped)) {
    if (GetLastError() != ERROR_LOCK_VIOLATION) return error(env, "Lock failed.");
    napi_value busy; if (napi_get_boolean(env, false, &busy) != napi_ok) return error(env, "Lock result failed."); return busy;
  }
  if (!private_handle(file, false) || !verified_chain(s)) return error(env, "Lock or directory is unverified.");
  napi_value acquired; if (napi_get_boolean(env, true, &acquired) != napi_ok) return error(env, "Lock result failed.");
  s->namespaceTracker = std::make_shared<NamespaceLockTracker>();
  s->lock = lockHandle.release(); return acquired;
}
static napi_value create_lock(napi_env env, napi_callback_info info) { return lock_impl(env, info, false); }
static napi_value existing_lock(napi_env env, napi_callback_info info) { return lock_impl(env, info, true); }
static napi_value revalidate_locked(napi_env env, napi_callback_info info) {
  napi_value args[1]; Session* s = argument(env, info, 1, args); if (!s) return nullptr;
  if (!locked(s)) return error(env, "Held lock or directory is unverified.");
  napi_value result; if (napi_get_boolean(env, true, &result) != napi_ok) return error(env, "Revalidation result failed."); return result;
}
static napi_value read_file(napi_env env, napi_callback_info info) {
  napi_value args[2]; Session* s = argument(env, info, 2, args); if (!s) return nullptr;
  std::wstring name; if (!locked(s) || !file_name(env, args[1], name)) return error(env, "Invalid read request.");
  HANDLE file; NTSTATUS status = relative_file(s, name, 1, 0x00120081, file);
  if (status == static_cast<NTSTATUS>(0xC0000034L)) {
    if (!locked(s)) return error(env, "Directory or lock is unverified.");
    napi_value absent; if (napi_get_null(env, &absent) != napi_ok) return error(env, "Read result failed."); return absent;
  }
  if (status != 0) return error(env, "File open failed.");
  UniqueHandle readHandle(file); LARGE_INTEGER size{};
  bool ok = private_handle(file, false) && GetFileSizeEx(file, &size) && size.QuadPart >= 0 && size.QuadPart <= 32LL * 1024 * 1024 + 65536;
  std::vector<BYTE> bytes; if (ok) bytes.resize(static_cast<size_t>(size.QuadPart));
  DWORD count = 0; size_t offset = 0;
  while (ok && offset < bytes.size()) {
    if (!ReadFile(file, bytes.data() + offset, static_cast<DWORD>(bytes.size() - offset), &count, nullptr) || !count) ok = false;
    else offset += count;
  }
  BYTE extra = 0;
  if (ok && (!ReadFile(file, &extra, 1, &count, nullptr) || count != 0)) ok = false;
  if (!ok || !private_handle(file, false) || !locked(s)) return error(env, "File is unverified or unreadable.");
  napi_value result; if (napi_create_buffer_copy(env, bytes.size(), bytes.data(), nullptr, &result) != napi_ok) return error(env, "Read result failed."); return result;
}
struct PendingFile {
  HANDLE file; bool pending = true;
  explicit PendingFile(HANDLE value) : file(value) {}
  bool discard() { FILE_DISPOSITION_INFO disposition{}; disposition.DeleteFile = TRUE;
    bool ok = !!SetFileInformationByHandle(file, FileDispositionInfo, &disposition, sizeof(disposition)); if (ok) pending = false; return ok; }
  ~PendingFile() { if (pending) discard(); if (file != INVALID_HANDLE_VALUE) CloseHandle(file); }
};
static napi_value write_file(napi_env env, napi_callback_info info, bool replace) {
  napi_value args[3]; Session* s = argument(env, info, 3, args); if (!s) return nullptr;
  std::wstring name; void* data = nullptr; size_t length = 0; bool isBuffer = false;
  if (!locked(s) || !file_name(env, args[1], name) || napi_is_buffer(env, args[2], &isBuffer) != napi_ok || !isBuffer ||
      napi_get_buffer_info(env, args[2], &data, &length) != napi_ok || length > 32u * 1024 * 1024 + 65536) return error(env, "Invalid create request.");
  if (replace) {
    HANDLE existing; NTSTATUS result = relative_file(s, name, 1, 0x00120081, existing);
    if (result != 0) return error(env, "Replacement target unavailable.");
    UniqueHandle held(existing);
    if (!private_handle(existing, false)) return error(env, "Replacement target is unverified.");
  }
  BYTE random[16]; if (BCryptGenRandom(nullptr, random, sizeof(random), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) return error(env, "Random generation failed.");
  static const wchar_t hex[] = L"0123456789abcdef"; std::wstring temporary = L"koed-";
  for (BYTE value : random) { temporary += hex[value >> 4]; temporary += hex[value & 15]; } temporary += L".tmp";
  size_t renameSize = offsetof(FILE_RENAME_INFO, FileName) + name.size() * sizeof(wchar_t);
  std::vector<BYTE> renameMemory(renameSize); auto rename = reinterpret_cast<FILE_RENAME_INFO*>(renameMemory.data());
  rename->ReplaceIfExists = replace; rename->RootDirectory = s->directory;
  rename->FileNameLength = static_cast<DWORD>(name.size() * sizeof(wchar_t)); memcpy(rename->FileName, name.data(), rename->FileNameLength);
  HANDLE file; NTSTATUS status = relative_file(s, temporary, 2, 0x00130182, file);
  if (status != 0) return error(env, "Temporary file creation failed.");
  PendingFile pending(file);
  try {
    bool ok = private_handle(file, false); DWORD written = 0;
    if (ok && length) ok = !!WriteFile(file, data, static_cast<DWORD>(length), &written, nullptr) && written == length;
    if (ok) ok = !!FlushFileBuffers(file) && locked(s);
    if (ok) {
      auto set = reinterpret_cast<NtSetInformationFileFn>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtSetInformationFile"));
      IO_STATUS_BLOCK io{}; ok = set && set(file, &io, rename, static_cast<ULONG>(renameSize), 10) == 0;
    }
    if (!ok) {
      if (!pending.discard()) return error(env, "Private file create failed; temporary cleanup failed.");
      return error(env, "Private file create failed.");
    }
    pending.pending = false; napi_value result;
    if (napi_get_undefined(env, &result) != napi_ok) return error(env, "Create result unavailable; commit may have succeeded."); return result;
  } catch (...) {
    if (pending.pending && !pending.discard()) return error(env, "Private file operation threw; temporary cleanup failed.");
    return error(env, "Private file operation threw; commit may have succeeded.");
  }
}
static napi_value create_file(napi_env env, napi_callback_info info) { return write_file(env, info, false); }
static napi_value replace_file(napi_env env, napi_callback_info info) { return write_file(env, info, true); }
static napi_value open_root(napi_env env, napi_callback_info info) {
  size_t count = 1; napi_value args[1];
  if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || count != 1) return error(env, "Invalid arguments.");
  return open_path(env, args[0], RootOperation::Open);
}
static napi_value probe_root_absent(napi_env env, napi_callback_info info) {
  size_t count = 1; napi_value args[1];
  if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || count != 1) return error(env, "Invalid arguments.");
  return open_path(env, args[0], RootOperation::Probe);
}
#ifdef KOED_ELECTRON
// The profile must be selected before Electron is ready to show its own dialogs.
static napi_value confirm_profile(napi_env env, napi_callback_info) {
  const int answer = MessageBoxW(nullptr,
      L"Create a new Koed profile for this Windows account?\n\n"
      L"Koed will start with empty local memory. Data from other installations will not be imported or changed.",
      L"Set up Koed", MB_YESNO | MB_DEFBUTTON2 | MB_ICONQUESTION);
  napi_value result;
  if ((answer != IDYES && answer != IDNO) || napi_get_boolean(env, answer == IDYES, &result) != napi_ok)
    return error(env, "Profile confirmation unavailable.");
  return result;
}
#endif
static napi_value current_user_sid(napi_env env, napi_callback_info) {
  std::vector<BYTE> token; PSID user = nullptr; LPWSTR text = nullptr;
  if (!current_sid(token, user) || !ConvertSidToStringSidW(user, &text)) return error(env, "Current user unavailable.");
  UniqueLocal sidMemory(text); napi_value result;
  if (napi_create_string_utf16(env, reinterpret_cast<char16_t*>(text), wcslen(text), &result) != napi_ok) return error(env, "SID conversion failed.");
  return result;
}
static napi_value system_root(napi_env env, napi_callback_info) {
  wchar_t windows[MAX_PATH]{}; UINT length = GetSystemWindowsDirectoryW(windows, MAX_PATH);
  if (length < 3 || length >= MAX_PATH || windows[1] != L':' || windows[2] != L'\\') return error(env, "Unsupported system volume.");
  napi_value result; if (napi_create_string_utf16(env, reinterpret_cast<char16_t*>(windows), 3, &result) != napi_ok) return error(env, "System root unavailable."); return result;
}
static napi_value create_root(napi_env env, napi_callback_info info) {
  size_t count = 1; napi_value args[1];
  if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || count != 1) return error(env, "Invalid arguments.");
  return open_path(env, args[0], RootOperation::Create);
}
static napi_value held_identity(napi_env env, napi_callback_info info) {
  napi_value args[1]; Session* s = argument(env, info, 1, args); if (!s) return nullptr;
  std::string volume, id;
  if (!verified_chain(s) || !capture_identity(s->directory, volume, id) ||
      volume != s->volumeGuid || id != s->fileIdentity || !verified_chain(s)) return error(env, "Held directory identity is unverified.");
  napi_value result, v, i;
  if (napi_create_object(env, &result) != napi_ok ||
      napi_create_string_utf8(env, volume.c_str(), volume.size(), &v) != napi_ok ||
      napi_create_string_utf8(env, id.c_str(), id.size(), &i) != napi_ok ||
      napi_set_named_property(env, result, "volumeGuid", v) != napi_ok ||
      napi_set_named_property(env, result, "fileId", i) != napi_ok) return error(env, "Identity result failed.");
  return result;
}
static napi_value close_root(napi_env env, napi_callback_info info) {
  napi_value args[1]; Session* s = argument(env, info, 1, args); if (!s) return nullptr;
  if (!close_session(s)) return error(env, "Held-root handle cleanup failed.");
  napi_value result;
  if (napi_get_undefined(env, &result) != napi_ok) return error(env, "Close result failed.");
  return result;
}
// Only fixed profile paths may be checked relative to the held runtime home.
static napi_value check_antigravity_profile(napi_env env, napi_callback_info info) {
  napi_value args[2]; Session* home = argument(env, info, 2, args); if (!home) return nullptr;
  bool selected = false;
  if (!home->namespaceDetached || !captured_session(home) || !runtime_home_handle(home->directory) ||
      napi_get_value_bool(env, args[1], &selected) != napi_ok)
    return error(env, "Runtime profile unavailable.");
  HANDLE config;
  if (relative_directory(home->directory, L"config", config) != 0)
    return error(env, "Configuration directory unavailable.");
  UniqueHandle heldConfig(config);
  if (!runtime_home_handle(config)) return error(env, "Configuration directory is not private.");
  if (selected) {
    HANDLE integrations, profile;
    if (relative_directory(home->directory, L"integrations", integrations) != 0)
      return error(env, "Integrations directory unavailable.");
    UniqueHandle heldIntegrations(integrations);
    if (!runtime_home_handle(integrations, true) ||
        relative_directory(integrations, L"antigravity-memory", profile) != 0)
      return error(env, "Antigravity profile unavailable.");
    UniqueHandle heldProfile(profile);
    if (!runtime_home_handle(profile, true)) return error(env, "Antigravity profile is not private.");
    HANDLE appData;
    if (relative_directory(profile, L"AppData", appData) != 0)
      return error(env, "Antigravity AppData unavailable.");
    UniqueHandle heldData(appData);
    if (!runtime_home_handle(appData, true)) return error(env, "Antigravity AppData is not private.");
    for (auto name : {L"Local", L"Roaming"}) {
      HANDLE folder;
      if (relative_directory(appData, name, folder) != 0)
        return error(env, "Antigravity data directory unavailable.");
      UniqueHandle heldFolder(folder);
      if (!runtime_home_handle(folder, true)) return error(env, "Antigravity data directory is not private.");
    }
  }
  napi_value result;
  if (!captured_session(home) || napi_get_boolean(env, true, &result) != napi_ok)
    return error(env, "Profile verification failed.");
  return result;
}
// The Local AI Runtime publishes by renaming a file created in run/. Both
// entries inherit the private runtime home's ACL, unlike the encrypted stores.
static napi_value read_runtime_registration(napi_env env, napi_callback_info info) {
  napi_value args[1]; Session* home = argument(env, info, 1, args); if (!home) return nullptr;
  if (!home->namespaceDetached || !captured_session(home) || !runtime_home_handle(home->directory))
    return error(env, "Runtime profile unavailable.");
  auto absent = [&]() -> napi_value {
    napi_value result;
    if (!captured_session(home) || napi_get_null(env, &result) != napi_ok)
      return error(env, "Registration status unavailable.");
    return result;
  };
  constexpr NTSTATUS notFound = static_cast<NTSTATUS>(0xC0000034L);
  Session run;
  NTSTATUS status = relative_directory(home->directory, L"run", run.directory);
  if (status == notFound) return absent();
  if (status != 0) return error(env, "Runtime directory unavailable.");
  UniqueHandle heldRun(run.directory);
  if (!runtime_home_handle(run.directory, true)) return error(env, "Invalid runtime directory.");
  HANDLE file;
  status = relative_file(&run, L"local-ai-runtime.json", 1, FILE_GENERIC_READ, file, FILE_SHARE_READ | FILE_SHARE_DELETE);
  if (status == notFound) return absent();
  if (status != 0) return error(env, "Runtime registration unavailable.");
  UniqueHandle heldFile(file);
  LARGE_INTEGER size{};
  if (!private_handle(file, false, true) || !GetFileSizeEx(file, &size) || size.QuadPart < 1 || size.QuadPart > 65536)
    return error(env, "Invalid runtime registration.");
  napi_value result; void* buffer = nullptr; DWORD read = 0;
  if (napi_create_buffer(env, size.LowPart, &buffer, &result) != napi_ok)
    return error(env, "Runtime registration allocation failed.");
  if (!ReadFile(file, buffer, size.LowPart, &read, nullptr) || read != size.LowPart ||
      !private_handle(file, false, true) || !runtime_home_handle(run.directory, true) || !captured_session(home)) {
    SecureZeroMemory(buffer, size.LowPart);
    return error(env, "Runtime registration read failed.");
  }
  return result;
}
// Keep both data directories and the private password file pinned until the
// synchronous initdb child returns. Windows also closes the file on process exit.
static napi_value with_initdb_password(napi_env env, napi_callback_info info) {
  napi_value args[3]; Session* s = argument(env, info, 3, args); if (!s) return nullptr;
  void* bytes = nullptr; size_t size = 0; bool buffer = false; napi_valuetype type;
  if (!s->namespaceDetached || !captured_session(s) || !runtime_home_handle(s->directory) ||
      napi_is_buffer(env, args[1], &buffer) != napi_ok || !buffer ||
      napi_get_buffer_info(env, args[1], &bytes, &size) != napi_ok || size < 2 || size > 65536 ||
      napi_typeof(env, args[2], &type) != napi_ok || type != napi_function)
    return error(env, "Invalid database initialization request.");
  HANDLE parent, cluster;
  if (relative_directory(s->directory, L"data", parent) != 0) return error(env, "Database parent unavailable.");
  UniqueHandle heldParent(parent);
  if (!runtime_home_handle(parent, true) || relative_directory(parent, L"postgres", cluster) != 0)
    return error(env, "Database directory unavailable.");
  UniqueHandle heldCluster(cluster);
  if (!runtime_home_handle(cluster, true)) return error(env, "Database directory is not private.");
  BYTE random[16]; if (BCryptGenRandom(nullptr, random, sizeof(random), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0)
    return error(env, "Temporary name unavailable.");
  std::string name = "initdb-";
  static const char hex[] = "0123456789abcdef";
  for (BYTE value : random) { name += hex[value >> 4]; name += hex[value & 15]; }
  std::wstring leaf(name.begin(), name.end());
  HANDLE file;
  if (relative_file(s, leaf, 2, DELETE | FILE_GENERIC_WRITE | FILE_READ_ATTRIBUTES, file, FILE_SHARE_READ, true) != 0)
    return error(env, "Private database initialization file unavailable.");
  UniqueHandle heldFile(file);
  DWORD written = 0;
  if (!private_handle(file, false) || !WriteFile(file, bytes, static_cast<DWORD>(size), &written, nullptr) ||
      written != size || !FlushFileBuffers(file) || !private_handle(file, false) || !captured_session(s))
    return error(env, "Private database initialization file failed.");
  napi_value receiver, filename, result;
  if (napi_get_undefined(env, &receiver) != napi_ok ||
      napi_create_string_utf8(env, name.c_str(), name.size(), &filename) != napi_ok)
    return error(env, "Database initialization path unavailable.");
  const napi_status status = napi_call_function(env, receiver, args[2], 1, &filename, &result);
  const bool closed = !!CloseHandle(heldFile.release());
  if (status == napi_pending_exception) return nullptr;
  if (!closed || status != napi_ok || !captured_session(s)) return error(env, "Database initialization cleanup failed.");
  HANDLE probe;
  const NTSTATUS absence = relative_file(s, leaf, 1, FILE_READ_ATTRIBUTES | SYNCHRONIZE, probe);
  if (absence == 0) CloseHandle(probe);
  if (absence != static_cast<NTSTATUS>(0xC0000034L)) return error(env, "Database initialization file cleanup is unverified.");
  return result;
}
template <napi_value (*Callback)(napi_env, napi_callback_info)>
static napi_value boundary(napi_env env, napi_callback_info info) noexcept {
  try { return Callback(env, info); } catch (...) { return error(env, "Native held-root operation failed; created objects or temporary files may remain."); }
}
static napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
    { "readRuntimeRegistration", nullptr, boundary<read_runtime_registration>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "checkAntigravityProfile", nullptr, boundary<check_antigravity_profile>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "withInitdbPassword", nullptr, boundary<with_initdb_password>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "openRoot", nullptr, boundary<open_root>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "probeRootAbsent", nullptr, boundary<probe_root_absent>, nullptr, nullptr, nullptr, napi_default, nullptr },
#ifdef KOED_ELECTRON
    { "confirmProfileCreation", nullptr, boundary<confirm_profile>, nullptr, nullptr, nullptr, napi_default, nullptr },
#endif
    { "currentUserSid", nullptr, boundary<current_user_sid>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "systemRoot", nullptr, boundary<system_root>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "createRootExclusive", nullptr, boundary<create_root>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "openChild", nullptr, boundary<open_child>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "openStateDirectory", nullptr, boundary<open_state_directory>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "createStateDirectory", nullptr, boundary<create_state_directory>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "probeChildAbsent", nullptr, boundary<probe_child_absent>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "createChildExclusive", nullptr, boundary<create_child>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "createRuntimeHomeExclusive", nullptr, boundary<create_runtime_home>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "revalidateRuntimeHome", nullptr, boundary<revalidate_runtime_home>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "detachNamespace", nullptr, boundary<detach_namespace>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "revalidateDetachedNamespace", nullptr, boundary<revalidate_detached_namespace>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "heldIdentity", nullptr, boundary<held_identity>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "createLock", nullptr, boundary<create_lock>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "openLock", nullptr, boundary<existing_lock>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "revalidateLocked", nullptr, boundary<revalidate_locked>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "read", nullptr, boundary<read_file>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "create", nullptr, boundary<create_file>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "replace", nullptr, boundary<replace_file>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "holdManifest", nullptr, boundary<hold_manifest>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "readHeldManifest", nullptr, boundary<read_manifest>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "readDetachedManifest", nullptr, boundary<read_detached_manifest>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "close", nullptr, boundary<close_root>, nullptr, nullptr, nullptr, napi_default, nullptr }
  };
  return napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties) == napi_ok ? exports : nullptr;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, init)

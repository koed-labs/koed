// Read-only inspection of the Desktop runtime and its generation metadata.
#define NAPI_VERSION 8
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winternl.h>
#include <bcrypt.h>
#include <node_api.h>
#include <cmath>
#include <cstddef>
#include <memory>
#include <string>
#include <vector>

// A named namespace keeps MSVC's Directory RTTI independent of the build path.
namespace koed::desktop_bundle {
void require(bool condition, const char* message) {
  if (!condition) throw message;
}

void check(napi_status status) {
  require(status == napi_ok, "Desktop bundle binding failed.");
}

struct Handle {
  HANDLE value = INVALID_HANDLE_VALUE;
  Handle() = default;
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
  ~Handle() { if (value != INVALID_HANDLE_VALUE && value) CloseHandle(value); }
};

// A child keeps its complete chain pinned even if JS closes the parent session.
struct Directory {
  Handle handle;
  Handle archive;
  std::shared_ptr<Directory> parent;
  ULONGLONG volume = 0;
  size_t depth = 0;
};
using Session = std::shared_ptr<Directory>;
constexpr napi_type_tag sessionTag = {0x7b19af802ae65543ULL, 0x9823f4e21a0601dbULL};

napi_value expose(napi_env env, Session directory) {
  auto owner = std::make_unique<Session>(directory);
  napi_value result;
  auto finalize = [](napi_env, void* data, void*) { delete static_cast<Session*>(data); };
  check(napi_create_external(env, owner.get(), finalize, nullptr, &result));
  Session* session = owner.release();
  napi_status status = napi_type_tag_object(env, result, &sessionTag);
  if (status != napi_ok) session->reset();
  check(status);
  return result;
}

Session& session(napi_env env, napi_value value) {
  bool tagged = false;
  void* data = nullptr;
  require(napi_check_object_type_tag(env, value, &sessionTag, &tagged) == napi_ok && tagged &&
          napi_get_value_external(env, value, &data) == napi_ok && data, "Invalid Desktop bundle session.");
  return *static_cast<Session*>(data);
}

std::wstring stringValue(napi_env env, napi_value value, size_t limit) {
  size_t length = 0;
  check(napi_get_value_string_utf16(env, value, nullptr, 0, &length));
  require(length && length <= limit, "Invalid Desktop bundle name length.");
  std::vector<char16_t> text(length + 1);
  check(napi_get_value_string_utf16(env, value, text.data(), text.size(), &length));
  return std::wstring(text.data(), text.data() + length);
}

void validateName(const std::wstring& name) {
  require(!name.empty() && name.size() <= 255 && name.back() != L'.' && name.back() != L' ' &&
          name.find_first_of(L"\\/:*?\"<>|") == std::wstring::npos, "Invalid Desktop bundle component.");
  for (wchar_t c : name) require(c >= 32, "Invalid Desktop bundle character.");
}

constexpr DWORD unsupported = FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE;
FILE_BASIC_INFO metadata(HANDLE handle, bool directory) {
  FILE_BASIC_INFO basic{};
  FILE_STANDARD_INFO standard{};
  require(GetFileType(handle) == FILE_TYPE_DISK &&
          GetFileInformationByHandleEx(handle, FileBasicInfo, &basic, sizeof(basic)) &&
          !(basic.FileAttributes & unsupported) &&
          GetFileInformationByHandleEx(handle, FileStandardInfo, &standard, sizeof(standard)) &&
          !standard.DeletePending && !!standard.Directory == directory &&
          (directory || standard.NumberOfLinks == 1), "Unsupported Desktop bundle entry.");
  if (directory) {
    FILE_CASE_SENSITIVE_INFO sensitivity{};
    require(GetFileInformationByHandleEx(handle, FileCaseSensitiveInfo, &sensitivity, sizeof(sensitivity)) &&
            sensitivity.Flags == 0, "Unsupported Desktop bundle directory.");
  }
  return basic;
}

ULONGLONG volumeOf(HANDLE handle) {
  FILE_ID_INFO id{};
  require(GetFileInformationByHandleEx(handle, FileIdInfo, &id, sizeof(id)), "Bundle volume unavailable.");
  return id.VolumeSerialNumber;
}

void validateChain(const Session& directory) {
  require(directory != nullptr, "Closed Desktop bundle session.");
  for (auto* current = directory.get(); current; current = current->parent.get())
    metadata(current->handle.value, true);
}

void openRelative(const Session& parent, const std::wstring& name, bool directory, Handle& out) {
  validateName(name);
  UNICODE_STRING text{};
  text.Buffer = const_cast<PWSTR>(name.c_str());
  text.Length = text.MaximumLength = static_cast<USHORT>(name.size() * sizeof(wchar_t));
  OBJECT_ATTRIBUTES attributes{};
  attributes.Length = sizeof(attributes);
  attributes.RootDirectory = parent->handle.value;
  attributes.ObjectName = &text;
  attributes.Attributes = 0x40 | 0x1000; // OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE
  using Open = NTSTATUS (NTAPI *)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK,
                                   PLARGE_INTEGER, ULONG, ULONG, ULONG, ULONG, PVOID, ULONG);
  static auto open = reinterpret_cast<Open>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtCreateFile"));
  IO_STATUS_BLOCK status{};
  const ULONG share = directory ? FILE_SHARE_READ | FILE_SHARE_WRITE : FILE_SHARE_READ;
  // OPEN_REPARSE_POINT | SYNCHRONOUS_IO_NONALERT | (DIRECTORY_FILE or NON_DIRECTORY_FILE).
  const ULONG options = 0x00200020 | (directory ? 0x01 : 0x40);
  const ACCESS_MASK access = FILE_READ_ATTRIBUTES | SYNCHRONIZE | (directory ? FILE_LIST_DIRECTORY : FILE_READ_DATA);
  require(open && open(&out.value, access, &attributes, &status, nullptr, 0, share, 1 /* FILE_OPEN */,
                       options, nullptr, 0) == 0 && status.Information == 1 /* FILE_OPENED */,
          "Desktop bundle entry open failed.");
  require(volumeOf(out.value) == parent->volume, "Desktop bundle volume changed.");
}

Session child(const Session& parent, const std::wstring& name) {
  require(parent->depth < 256, "Desktop bundle directory depth exceeded.");
  auto next = std::make_shared<Directory>();
  next->parent = parent;
  next->depth = parent->depth + 1;
  next->volume = parent->volume;
  openRelative(parent, name, true, next->handle);
  metadata(next->handle.value, true);
  return next;
}

napi_value openRoot(napi_env env, napi_value* args) {
  const auto path = stringValue(env, args[0], 32760);
  require(path.size() > 3 && ((path[0] >= L'A' && path[0] <= L'Z') || (path[0] >= L'a' && path[0] <= L'z')) &&
          path[1] == L':' && path[2] == L'\\', "Expected an absolute Desktop bundle path.");
  const auto drive = path.substr(0, 3);
  require(GetDriveTypeW(drive.c_str()) == DRIVE_FIXED, "Expected a fixed Desktop bundle drive.");
  auto current = std::make_shared<Directory>();
  current->handle.value = CreateFileW(drive.c_str(), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  HANDLE root = current->handle.value;
  require(root != INVALID_HANDLE_VALUE, "Desktop bundle drive open failed.");
  metadata(root, true);
  wchar_t filesystem[32]{}, resolved[64]{};
  require(GetVolumeInformationByHandleW(root, nullptr, 0, nullptr, nullptr, nullptr, filesystem, 32) &&
          _wcsicmp(filesystem, L"NTFS") == 0 &&
          GetFinalPathNameByHandleW(root, resolved, 64, VOLUME_NAME_GUID) == 49 &&
          wcsncmp(resolved, L"\\\\?\\Volume{", 11) == 0 && resolved[47] == L'}' && resolved[48] == L'\\',
          "Expected a local NTFS volume root.");
  current->volume = volumeOf(root);
  size_t start = 3;
  while (start < path.size()) {
    const auto end = path.find(L'\\', start);
    current = child(current, path.substr(start, end - start));
    if (end == std::wstring::npos) break;
    start = end + 1;
  }
  validateChain(current);
  return expose(env, current);
}

napi_value openChild(napi_env env, napi_value* args) {
  auto parent = session(env, args[0]);
  validateChain(parent);
  return expose(env, child(parent, stringValue(env, args[1], 255)));
}

bool unchanged(const FILE_BASIC_INFO& before, const FILE_BASIC_INFO& after) {
  return before.ChangeTime.QuadPart == after.ChangeTime.QuadPart &&
         before.LastWriteTime.QuadPart == after.LastWriteTime.QuadPart;
}

napi_value listChildren(napi_env env, napi_value* args) {
  auto parent = session(env, args[0]);
  validateChain(parent);
  HANDLE handle = parent->handle.value;
  const auto before = metadata(handle, true);
  napi_value result;
  check(napi_create_array(env, &result));
  std::vector<BYTE> buffer(64 * 1024);
  auto kind = FileIdBothDirectoryRestartInfo;
  DWORD index = 0, entries = 0;
  while (GetFileInformationByHandleEx(handle, kind, buffer.data(), static_cast<DWORD>(buffer.size()))) {
    kind = FileIdBothDirectoryInfo;
    size_t offset = 0;
    for (;;) {
      constexpr size_t prefix = offsetof(FILE_ID_BOTH_DIR_INFO, FileName);
      require(++entries <= 200002 && offset <= buffer.size() - prefix, "Desktop bundle listing limit exceeded.");
      const auto* row = reinterpret_cast<const FILE_ID_BOTH_DIR_INFO*>(buffer.data() + offset);
      require(row->FileNameLength % 2 == 0 && row->FileNameLength <= buffer.size() - offset - prefix &&
              row->ShortNameLength >= 0 && row->ShortNameLength % 2 == 0 &&
              static_cast<size_t>(row->ShortNameLength) <= sizeof(row->ShortName), "Malformed bundle directory entry.");
      std::wstring name(row->FileName, row->FileNameLength / 2);
      if (name != L"." && name != L"..") {
        validateName(name);
        require(index < 200000 && !(row->FileAttributes & unsupported), "Unsupported Desktop bundle listing.");
        napi_value item, text, shortName, directory;
        check(napi_create_object(env, &item));
        check(napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(name.data()), name.size(), &text));
        check(napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(row->ShortName), row->ShortNameLength / 2, &shortName));
        check(napi_get_boolean(env, (row->FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0, &directory));
        check(napi_set_named_property(env, item, "name", text));
        check(napi_set_named_property(env, item, "shortName", shortName));
        check(napi_set_named_property(env, item, "directory", directory));
        check(napi_set_element(env, result, index++, item));
      }
      if (!row->NextEntryOffset) break;
      require(row->NextEntryOffset >= prefix + row->FileNameLength && row->NextEntryOffset % 8 == 0 &&
              row->NextEntryOffset <= buffer.size() - offset, "Malformed bundle directory offset.");
      offset += row->NextEntryOffset;
    }
  }
  require(GetLastError() == ERROR_NO_MORE_FILES && unchanged(before, metadata(handle, true)),
          "Desktop bundle listing failed or changed.");
  validateChain(parent);
  return result;
}

struct Sha256 {
  BCRYPT_ALG_HANDLE algorithm = nullptr;
  BCRYPT_HASH_HANDLE hash = nullptr;
  ~Sha256() {
    if (hash) BCryptDestroyHash(hash);
    if (algorithm) BCryptCloseAlgorithmProvider(algorithm, 0);
  }
};

// Keep the verified path and archive immutable while Node streams the tarball.
napi_value holdArchive(napi_env env, napi_value* args) {
  auto parent = session(env, args[0]);
  validateChain(parent);
  const auto name = stringValue(env, args[1], 255);
  require(parent->archive.value == INVALID_HANDLE_VALUE &&
          name.rfind(L"koed-", 0) == 0 && name.size() > 7 &&
          name.compare(name.size() - 7, 7, L".tar.gz") == 0, "Expected a component archive.");
  openRelative(parent, name, false, parent->archive);
  metadata(parent->archive.value, false);
  napi_value result;
  check(napi_get_undefined(env, &result));
  return result;
}

size_t metadataLimit(const std::wstring& name) {
  constexpr size_t mib = 1024 * 1024;
  if (name == L"desktop-bundle.json" || name == L"generation.json") return mib;
  if (name == L"desktop-bundle-manifest.json") return 64 * mib;
  if (name == L"component.json") return 64 * mib + 32768;
  if (name.size() == 29 && name.substr(24) == L".json" &&
      name.find_first_not_of(L"0123456789abcdef") == 24) return 4096;
  throw "Expected Desktop bundle metadata.";
}

template<bool manifest>
napi_value readFile(napi_env env, napi_value* args) {
  auto parent = session(env, args[0]);
  validateChain(parent);
  auto name = stringValue(env, args[1], 255);
  double limit = 0;
  check(napi_get_value_double(env, args[2], &limit));
  const auto maximum = manifest ? metadataLimit(name) : 1024u * 1024 * 1024;
  require(std::isfinite(limit) && limit >= 0 && limit <= static_cast<double>(maximum) &&
          std::floor(limit) == limit, "Invalid Desktop bundle size limit.");
  Handle file;
  openRelative(parent, name, false, file);
  const auto before = metadata(file.value, false);
  LARGE_INTEGER size{}, after{};
  require(GetFileSizeEx(file.value, &size) && size.QuadPart >= 0 && size.QuadPart <= static_cast<LONGLONG>(limit),
          "Desktop bundle file size exceeded.");
  Sha256 sha;
  if (!manifest) {
    require(BCryptOpenAlgorithmProvider(&sha.algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) >= 0 &&
            BCryptCreateHash(sha.algorithm, &sha.hash, nullptr, 0, nullptr, 0, 0) >= 0, "SHA-256 initialization failed.");
  }
  std::vector<BYTE> bytes(manifest ? static_cast<size_t>(size.QuadPart) : 32);
  std::vector<BYTE> buffer(64 * 1024);
  size_t total = 0;
  for (;;) {
    DWORD count = 0;
    require(ReadFile(file.value, buffer.data(), static_cast<DWORD>(buffer.size()), &count, nullptr),
            "Desktop bundle read failed.");
    if (!count) break;
    require(total + count <= static_cast<size_t>(size.QuadPart), "Desktop bundle file grew.");
    if (manifest) memcpy(bytes.data() + total, buffer.data(), count);
    else require(BCryptHashData(sha.hash, buffer.data(), count, 0) >= 0, "SHA-256 update failed.");
    total += count;
  }
  require(total == static_cast<size_t>(size.QuadPart) && GetFileSizeEx(file.value, &after) &&
          size.QuadPart == after.QuadPart && unchanged(before, metadata(file.value, false)), "Desktop bundle file changed.");
  validateChain(parent);
  if (!manifest) require(BCryptFinishHash(sha.hash, bytes.data(), 32, 0) >= 0, "SHA-256 finalization failed.");
  napi_value data, result, length;
  check(napi_create_buffer_copy(env, bytes.size(), bytes.data(), nullptr, &data));
  if (manifest) return data;
  check(napi_create_object(env, &result));
  check(napi_create_double(env, static_cast<double>(total), &length));
  check(napi_set_named_property(env, result, "hash", data));
  check(napi_set_named_property(env, result, "size", length));
  return result;
}

napi_value closeSession(napi_env env, napi_value* args) {
  session(env, args[0]).reset();
  napi_value result;
  check(napi_get_undefined(env, &result));
  return result;
}

template<size_t count, napi_value (*callback)(napi_env, napi_value*)>
napi_value boundary(napi_env env, napi_callback_info info) noexcept {
  try {
    napi_value args[count + 1];
    size_t argc = count + 1;
    check(napi_get_cb_info(env, info, &argc, args, nullptr, nullptr));
    require(argc == count, "Invalid Desktop bundle arguments.");
    return callback(env, args);
  } catch (const char* message) {
    napi_throw_error(env, nullptr, message);
  } catch (...) {
    napi_throw_error(env, nullptr, "Native Desktop bundle operation failed.");
  }
  return nullptr;
}
} // namespace koed::desktop_bundle

NAPI_MODULE_INIT() {
  using namespace koed::desktop_bundle;
  napi_property_descriptor properties[] = {
    {"openRoot", nullptr, boundary<1, openRoot>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"openChild", nullptr, boundary<2, openChild>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"listChildren", nullptr, boundary<1, listChildren>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"hashChild", nullptr, boundary<3, readFile<false>>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"readChild", nullptr, boundary<3, readFile<true>>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"holdArchive", nullptr, boundary<2, holdArchive>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"close", nullptr, boundary<1, closeSession>, nullptr, nullptr, nullptr, napi_default, nullptr}
  };
  return napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties) == napi_ok
      ? exports : nullptr;
}

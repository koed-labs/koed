// Unselected Node-API DPAPI component. Not a storage session or admission policy.
#define NAPI_VERSION 8
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wincrypt.h>
#include <node_api.h>

namespace {
struct Output {
  DATA_BLOB blob{};
  bool valid = false;
  ~Output() {
    if (blob.pbData) {
      if (blob.cbData && (valid || blob.cbData <= 2097152)) SecureZeroMemory(blob.pbData, blob.cbData);
      LocalFree(blob.pbData);
    }
  }
};
napi_value error(napi_env env, const char* message) {
  napi_throw_error(env, nullptr, message);
  return nullptr;
}
napi_value transform(napi_env env, napi_callback_info info, bool protect) {
  size_t count = 1; napi_value inputValue; bool isBuffer = false;
  if (napi_get_cb_info(env, info, &count, &inputValue, nullptr, nullptr) != napi_ok || count != 1 ||
      napi_is_buffer(env, inputValue, &isBuffer) != napi_ok || !isBuffer) return error(env, "Invalid DPAPI input.");
  void* data = nullptr; size_t length = 0;
  if (napi_get_buffer_info(env, inputValue, &data, &length) != napi_ok || !data || !length ||
      length > (protect ? 1048576u : 2097152u)) return error(env, "Invalid DPAPI input.");
  DATA_BLOB input{static_cast<DWORD>(length), static_cast<BYTE*>(data)};
  Output output;
  output.valid = protect ? !!CryptProtectData(&input, nullptr, nullptr, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &output.blob) :
      !!CryptUnprotectData(&input, nullptr, nullptr, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &output.blob);
  if (!output.valid || !output.blob.pbData || !output.blob.cbData || output.blob.cbData > 2097152u)
    return error(env, "DPAPI operation failed.");
  napi_value result;
  if (napi_create_buffer_copy(env, output.blob.cbData, output.blob.pbData, nullptr, &result) != napi_ok)
    return error(env, "DPAPI result unavailable.");
  return result;
}
template <bool Protect>
napi_value boundary(napi_env env, napi_callback_info info) noexcept {
  try { return transform(env, info, Protect); }
  catch (...) { return error(env, "Native DPAPI operation failed."); }
}
napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
    { "protect", nullptr, boundary<true>, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "unprotect", nullptr, boundary<false>, nullptr, nullptr, nullptr, napi_default, nullptr }
  };
  return napi_define_properties(env, exports, 2, properties) == napi_ok ? exports : nullptr;
}
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, init)

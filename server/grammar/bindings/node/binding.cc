#include <napi.h>
#include "tree_sitter/parser.h"

extern "C" const TSLanguage *tree_sitter_daslang();

// Must match LANGUAGE_TYPE_TAG in tree-sitter/src/language.cc
static const napi_type_tag LANGUAGE_TYPE_TAG = {
  0x8AF2E5212AD58ABF, 0xD5006CAD83ABBA16
};

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  auto ext = Napi::External<TSLanguage>::New(env, const_cast<TSLanguage*>(tree_sitter_daslang()));
  napi_type_tag_object(env, ext, &LANGUAGE_TYPE_TAG);
  exports.Set("name", Napi::String::New(env, "daslang"));
  exports.Set("language", ext);
  return exports;
}

NODE_API_MODULE(tree_sitter_daslang_binding, Init)

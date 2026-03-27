{
  "targets": [{
    "target_name": "tree_sitter_daslang_binding",
    "include_dirs": [
      "node_modules/node-addon-api",
      "../../daScript/tree-sitter-daslang/src"
    ],
    "sources": [
      "bindings/node/binding.cc",
      "../../daScript/tree-sitter-daslang/src/parser.c",
      "../../daScript/tree-sitter-daslang/src/scanner.c"
    ],
    "cflags_c": ["-std=c99", "-w"],
    "cflags_cc!": ["-fno-exceptions"],
    "defines": ["NAPI_VERSION=8"],
    "msvs_settings": {
      "VCCLCompilerTool": { "ExceptionHandling": 1 }
    }
  }]
}

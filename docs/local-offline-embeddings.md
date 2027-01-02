# Optional, verified offline embeddings

Default retrieval does not require a learned model. This feature is opt-in; do not enable transformer embeddings in an offline deployment until a legally usable, self-contained ONNX bundle has been explicitly staged and its manifest independently verified. Context Engine does not fetch or install model files in offline mode.

Set the feature flags and model configuration in the process environment:

```sh
CONTEXT_ENGINE_OFFLINE_ONLY=1
CE_RETRIEVAL_LANCEDB_V1=true
CE_RETRIEVAL_TRANSFORMER_EMBEDDINGS_V1=true
CE_RETRIEVAL_TRANSFORMER_MODEL_ID=Xenova/all-MiniLM-L6-v2
CE_RETRIEVAL_TRANSFORMER_VECTOR_DIMENSION=384
CE_RETRIEVAL_TRANSFORMER_LOCAL_MODEL_PATH=/absolute/path/to/actual/model/bundle
CE_RETRIEVAL_TRANSFORMER_LOCAL_MANIFEST=/absolute/path/to/verified-manifest.json
```

The local model path is the actual bundle directory, not a root directory under which the library should search for a model name. UNC/network-share paths and symbolic links are not accepted. The manifest schema is:

```json
{
  "version": 1,
  "modelId": "Xenova/all-MiniLM-L6-v2",
  "revision": "<pinned 40-character revision>",
  "vectorDimension": 384,
  "dtype": "q8",
  "files": [
    {"path": "config.json", "bytes": 1, "sha256": "<actual 64-character digest>"},
    {"path": "tokenizer.json", "bytes": 1, "sha256": "<actual 64-character digest>"},
    {"path": "tokenizer_config.json", "bytes": 1, "sha256": "<actual 64-character digest>"},
    {"path": "onnx/model_quantized.onnx", "bytes": 1, "sha256": "<actual 64-character digest>"}
  ]
}
```

The above is a schema example only, intentionally not a usable manifest. Use actual verified file sizes and SHA-256 hashes from trusted, licensed assets; include any tokenizer assets needed by your model. Supported formats are a self-contained FP32 (`onnx/model.onnx`) or Q8 (`onnx/model_quantized.onnx`) model with the listed tokenizer/config files. Bundles are limited to 512 MiB. External-data tensors and training/function graphs are rejected; a local copy is not a sandbox for arbitrary untrusted ML models. Verify origin and license independently.

The strict runtime verifies each listed asset's content and size into a privately owned temporary directory, uses a separate local-only CPU inference process with remote retrieval and external caches disabled, and associates its persistent vectors with the model manifest fingerprint (including weights, dtype and revision). Missing or tampered assets, malformed/unsupported ONNX, wrong dimensions, or load failure leave the learned lane degraded and do not replace earlier persisted vectors with hash vectors. Ordinary lexical/graph retrieval remains available. Optional transformer reranking does not initiate a separate model download in offline/local-only mode.

The synthetic fixture tests native execution and model lifecycle but is not a pretrained semantic model or relevance benchmark. Validate actual licensed learned weights on the target environment before enabling this configuration or making a retrieval-quality claim.

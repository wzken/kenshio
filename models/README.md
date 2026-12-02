# Optional baked bge-m3 model

`full` Docker target uses the Transformers.js-compatible `Xenova/bge-m3` q8
snapshot. You can either:

1. Let the image build download it (default):
   `docker build --target full -t kenshio/bot:full .`
   Use `--build-arg KENSHIO_MODEL_MIRROR=https://hf-mirror.com` for a mirror.
2. Pre-download it on the host and let the build copy it:
   ```bash
   node scripts/fetch-bge-m3.mjs --dest models/bge-m3-q8
   docker build --target full -t kenshio/bot:full .
   ```

Expected layout (only the q8 ONNX file is fetched, ~570 MB):

```
models/bge-m3-q8/
├── config.json
├── tokenizer.json
├── tokenizer_config.json
├── special_tokens_map.json
├── sentencepiece.bpe.model        # optional
└── onnx/model_quantized.onnx
```

The image sets `KENSHIO_BGE_M3_DIR=/app/models/bge-m3-q8`; `slim` leaves it
unset and Transformers.js downloads into `data/models/` on first use.

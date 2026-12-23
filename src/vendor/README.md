OCR vendor files are downloaded at CI build time (pinned versions + SHA-256
verified in .github/workflows/build.yml), not committed to git:
- tesseract.js 5.1.1 (Apache-2.0) dist/tesseract.min.js, dist/worker.min.js
- tesseract.js-core 5.1.1 (Apache-2.0) tesseract-core-simd-lstm.wasm.js
- chi_sim traineddata 4.0.0_fast (Apache-2.0, tessdata) lang/chi_sim.traineddata.gz
Local dev: place the same files here manually, or OCR quota grab will report
the component missing and keep the last known value.

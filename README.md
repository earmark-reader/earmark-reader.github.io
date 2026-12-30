# Earmark

Opens a PDF in the browser and reads it aloud, from 0.5 to 20 times normal speed. PDFs stay on your device and are never uploaded.

It is a static site with no build step. Serve this folder with any web server, or publish it with GitHub Pages.

## Credits

- [PDF.js](https://github.com/mozilla/pdf.js) (Apache 2.0) shows the pages
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) (MIT) runs the voices
- [piper-tts-web](https://www.npmjs.com/package/@mintplex-labs/piper-tts-web) (MIT) and [piper-wasm](https://www.npmjs.com/package/@diffusionstudio/piper-wasm), which includes [eSpeak NG](https://github.com/espeak-ng/espeak-ng) (GPL 3.0), work out pronunciation
- [Piper voices](https://huggingface.co/diffusionstudio/piper-voices) are downloaded from Hugging Face when first used; each has its own licence
- [Atkinson Hyperlegible](https://www.brailleinstitute.org/freefont/) by the Braille Institute

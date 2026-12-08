
"use strict";

let detector = null;
let detectorReady = false;
let busy = false;

function reportError(error) {
  self.postMessage({
    type: "error",
    message: error && error.message
      ? error.message
      : String(error)
  });
}

async function initializeDetector() {
  importScripts("./apriltag_wasm.js");

  if (typeof AprilTagWasm !== "function")
    throw new Error("AprilTagWasm is unavailable");

  const module = await AprilTagWasm({
    locateFile: file => "./" + file,
    print: () => {},
    printErr: message => console.warn(message)
  });

  const init = module.cwrap("atagjs_init", "number", []);
  const setOptions = module.cwrap(
    "atagjs_set_detector_options",
    "number",
    [
      "number", "number", "number",
      "number", "number", "number", "number"
    ]
  );

  const setBuffer = module.cwrap(
    "atagjs_set_img_buffer",
    "number",
    ["number", "number", "number"]
  );

  const detect = module.cwrap(
    "atagjs_detect",
    "number",
    []
  );

  const destroy = module.cwrap(
    "atagjs_destroy",
    "number",
    []
  );

  init();

  setOptions(
    1.5,
    0,
    1,
    1,
    24,
    0,
    0
  );

  detector = {
    module,
    setBuffer,
    detect,
    destroy
  };

  detectorReady = true;
  self.postMessage({ type: "ready" });
}

function detectFrame(payload) {
  const { width, height, pixels } = payload;

  if (!detectorReady || !detector)
    throw new Error("Detector is not ready");

  if (!Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width <= 0 ||
      height <= 0)
    throw new Error("Invalid frame dimensions");

  const gray = new Uint8Array(pixels);

  if (gray.length !== width * height)
    throw new Error("Invalid grayscale buffer size");

  const { module, setBuffer, detect } = detector;

  const imagePointer = setBuffer(width, height, width);

  if (!imagePointer)
    throw new Error("Cannot allocate AprilTag image buffer");

  module.HEAPU8.set(gray, imagePointer);

  const resultPointer = detect();

  if (!resultPointer)
    return [];

  const length = module.getValue(resultPointer, "i32");

  if (length <= 0)
    return [];

  const textPointer = module.getValue(
    resultPointer + 4, "i32"
  );

  if (!textPointer)
    return [];

  const jsonBytes = module.HEAPU8.slice(
    textPointer,
    textPointer + length
  );

  const json = new TextDecoder().decode(jsonBytes);
  const results = JSON.parse(json);

  if (!Array.isArray(results))
    return [];

  return results
    .filter(item =>
      item &&
      Number.isInteger(item.id) &&
      Array.isArray(item.corners) &&
      item.corners.length === 4
    )
    .map(item => ({
      id: item.id,
      corners: item.corners.map(point => ({
        x: Number(point.x),
        y: Number(point.y)
      })),
      center: item.center || null
    }));
}

self.onmessage = async event => {
  const message = event.data;

  if (!message || !message.type)
    return;

  if (message.type === "frame") {
    if (!detectorReady || busy)
      return;

    busy = true;

    try {
      const started = performance.now();
      const tags = detectFrame(message);

      self.postMessage({
        type: "detections",
        tags,
        width: message.width,
        height: message.height,
        processingMs: Math.round(
          performance.now() - started
        )
      });
    }
    catch (error) {
      reportError(error);
    }
    finally {
      busy = false;
    }

    return;
  }

  if (message.type === "reset") {
    self.postMessage({ type: "resetComplete" });
  }
};

initializeDetector().catch(reportError);

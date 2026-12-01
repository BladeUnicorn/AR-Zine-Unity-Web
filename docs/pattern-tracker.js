
(() => {
  "use strict";

  const config = {
    patternFolder: "./patterns/",
    patternCount: 8,
    printedWidthMeters: 0.10,
    printedHeightMeters: 0.20,

    scanWidth: 192,
    scanIntervalMs: 900,
    targetWidth: 96,
    targetHeight: 192,

    coarseColumns: 7,
    coarseRows: 14,
    fineColumns: 13,
    fineRows: 26,

    portraitWidths: [32, 46, 64, 88, 116],
    landscapeHeights: [26, 38, 54, 72],
    positionStepFactor: 0.35,

    coarseErrorLimit: 0.38,
    maximumMatchError: 0.23,
    minimumMatchMargin: 0.018,
    maximumDetections: 8,
    detectionHoldMs: 2400,

    verticalFovDegrees: 60,
    mirrorVideo: false,

    unityObject: "PatternTrackingSystem",
    unityMethod: "ReceivePatternPose",

    debug: true
  };

  const state = {
    ready: false,
    scanning: false,
    videoReady: false,
    targetsLoaded: 0,
    scanCount: 0,
    candidateCount: 0,
    detections: [],
    lastScanDurationMs: 0,
    stage: "Not started",
    lastError: ""
  };

  window.ManifestoPatternStatus = state;

  let video = null;
  let canvas = null;
  let context = null;
  let targets = [];
  let initialized = false;
  let initializing = null;
  let scanning = false;
  let scanToken = 0;

  const lastDetected = new Map();

  function log(...args) {
    if (config.debug)
      console.log("[ManifestoPattern]", ...args);
  }

  function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const image = new Image();

      image.onload = () => resolve(image);
      image.onerror = () => reject(
        new Error("Failed to load " + src)
      );

      image.src = src;
    });
  }

  function getSamples(pixels, width, height, cols, rows) {
    const result = [];

    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const u = (x + 0.5) / cols;
        const v = (y + 0.5) / rows;

        const px = Math.min(width - 1, Math.floor(u * width));
        const py = Math.min(height - 1, Math.floor(v * height));
        const index = (py * width + px) * 4;

        result.push({
          u,
          v,
          r: pixels[index],
          g: pixels[index + 1],
          b: pixels[index + 2]
        });
      }
    }

    return result;
  }

  async function loadTargets() {
    state.stage = "Loading PNG targets";

    const referenceCanvas = document.createElement("canvas");
    referenceCanvas.width = config.targetWidth;
    referenceCanvas.height = config.targetHeight;

    const referenceContext = referenceCanvas.getContext("2d", {
      willReadFrequently: true
    });

    if (!referenceContext)
      throw new Error("Cannot create reference canvas");

    const loaded = [];

    for (let id = 1; id <= config.patternCount; id++) {
      const filename = "Page_" + id + ".png";
      const image = await loadImage(
        config.patternFolder + filename
      );

      referenceContext.clearRect(
        0, 0,
        config.targetWidth,
        config.targetHeight
      );

      referenceContext.drawImage(
        image, 0, 0,
        config.targetWidth,
        config.targetHeight
      );

      const pixels = referenceContext.getImageData(
        0, 0,
        config.targetWidth,
        config.targetHeight
      ).data;

      loaded.push({
        id,
        coarse: getSamples(
          pixels,
          config.targetWidth,
          config.targetHeight,
          config.coarseColumns,
          config.coarseRows
        ),
        fine: getSamples(
          pixels,
          config.targetWidth,
          config.targetHeight,
          config.fineColumns,
          config.fineRows
        )
      });

      state.targetsLoaded = loaded.length;
      await delay(0);
    }

    targets = loaded;
  }

  function getVideo() {
    const element = document.getElementById("camera");

    if (element &&
        element.readyState >= 2 &&
        element.videoWidth > 0 &&
        element.videoHeight > 0) {
      return element;
    }

    return null;
  }

  async function waitForVideo() {
    state.stage = "Waiting for camera";

    for (let i = 0; i < 120; i++) {
      const element = getVideo();

      if (element)
        return element;

      await delay(250);
    }

    throw new Error(
      "Camera not ready. Press Start Camera first."
    );
  }

  async function initialize() {
    if (initialized)
      return;

    if (initializing)
      return initializing;

    initializing = (async () => {
      state.stage = "Initializing Canvas";
      state.lastError = "";

      canvas = document.createElement("canvas");
      context = canvas.getContext("2d", {
        willReadFrequently: true
      });

      if (!context)
        throw new Error("Canvas 2D is unavailable");

      await loadTargets();

      video = await waitForVideo();
      state.videoReady = true;

      initialized = true;
      state.ready = true;
      state.stage = "Ready";

      log("Initialized without OpenCV.");
    })();

    try {
      await initializing;
    }
    catch (error) {
      state.stage = "Initialization failed";
      state.lastError = String(error);
      console.error("[ManifestoPattern]", error);
      throw error;
    }
    finally {
      initializing = null;
    }
  }

  function sendToUnity(data) {
    const unity = window.ARFishingUnity;

    if (!unity ||
        typeof unity.SendMessage !== "function")
      return false;

    try {
      unity.SendMessage(
        config.unityObject,
        config.unityMethod,
        JSON.stringify(data)
      );

      return true;
    }
    catch (error) {
      state.lastError = "Unity: " + String(error);
      return false;
    }
  }

  function captureFrame() {
    const factor = Math.min(
      1,
      config.scanWidth / video.videoWidth
    );

    const width = Math.max(
      1,
      Math.round(video.videoWidth * factor)
    );

    const height = Math.max(
      1,
      Math.round(video.videoHeight * factor)
    );

    if (canvas.width !== width)
      canvas.width = width;

    if (canvas.height !== height)
      canvas.height = height;

    context.save();

    if (config.mirrorVideo) {
      context.translate(width, 0);
      context.scale(-1, 1);
    }

    context.drawImage(
      video,
      0, 0,
      width, height
    );

    context.restore();

    return context.getImageData(
      0, 0, width, height
    );
  }

  function mapSample(sample, candidate) {
    const u = sample.u;
    const v = sample.v;

    let x, y;

    switch (candidate.rotation) {
      case 1:
        x = 1 - v;
        y = u;
        break;

      case 2:
        x = 1 - u;
        y = 1 - v;
        break;

      case 3:
        x = v;
        y = 1 - u;
        break;

      default:
        x = u;
        y = v;
        break;
    }

    return {
      x: candidate.x + x * candidate.width,
      y: candidate.y + y * candidate.height
    };
  }

  function compareCandidate(frame, candidate, samples, stopAt) {
    const pixels = frame.data;
    const width = frame.width;
    const height = frame.height;

    let error = 0;
    let count = 0;

    for (const sample of samples) {
      const point = mapSample(sample, candidate);

      const x = Math.round(point.x);
      const y = Math.round(point.y);

      if (x < 0 || y < 0 ||
          x >= width || y >= height)
        return Infinity;

      const index = (y * width + x) * 4;

      const dr = Math.abs(pixels[index] - sample.r);
      const dg = Math.abs(pixels[index + 1] - sample.g);
      const db = Math.abs(pixels[index + 2] - sample.b);

      error += dr + dg + db;
      count += 3;

      if (count >= 36 &&
          error / (count * 255) > stopAt + 0.18)
        return Infinity;
    }

    return error / Math.max(1, count * 255);
  }

  function createCandidates(frame) {
    const list = [];
    const width = frame.width;
    const height = frame.height;

    for (const shortSide of config.portraitWidths) {
      const w = shortSide;
      const h = shortSide * 2;

      if (w > width || h > height)
        continue;

      const step = Math.max(
        9,
        Math.round(shortSide * config.positionStepFactor)
      );

      for (let y = 0; y <= height - h; y += step) {
        for (let x = 0; x <= width - w; x += step) {
          list.push({ x, y, width: w, height: h, rotation: 0 });
          list.push({ x, y, width: w, height: h, rotation: 2 });
        }
      }
    }

    for (const shortSide of config.landscapeHeights) {
      const w = shortSide * 2;
      const h = shortSide;

      if (w > width || h > height)
        continue;

      const step = Math.max(
        9,
        Math.round(shortSide * config.positionStepFactor)
      );

      for (let y = 0; y <= height - h; y += step) {
        for (let x = 0; x <= width - w; x += step) {
          list.push({ x, y, width: w, height: h, rotation: 1 });
          list.push({ x, y, width: w, height: h, rotation: 3 });
        }
      }
    }

    return list;
  }

  function rectangleOverlap(a, b) {
    const left = Math.max(a.x, b.x);
    const top = Math.max(a.y, b.y);

    const right = Math.min(
      a.x + a.width,
      b.x + b.width
    );

    const bottom = Math.min(
      a.y + a.height,
      b.y + b.height
    );

    const intersection =
      Math.max(0, right - left) *
      Math.max(0, bottom - top);

    const union =
      a.width * a.height +
      b.width * b.height -
      intersection;

    return union > 0 ? intersection / union : 0;
  }

  function estimatePose(candidate, frame, id, score) {
    const fy = frame.height / (
      2 * Math.tan(
        config.verticalFovDegrees * Math.PI / 360
      )
    );

    const fx = fy;
    const portrait = candidate.rotation % 2 === 0;

    const observedShortSide = portrait
      ? candidate.width
      : candidate.height;

    const physicalWidth = config.printedWidthMeters;
    const z = fx * physicalWidth /
      Math.max(1, observedShortSide);

    const cx = candidate.x + candidate.width * 0.5;
    const cy = candidate.y + candidate.height * 0.5;

    const x = (cx - frame.width * 0.5) * z / fx;
    const y = -(cy - frame.height * 0.5) * z / fy;

    const angle = -candidate.rotation * Math.PI * 0.5;

    return {
      patternID: id,
      visible: true,
      x,
      y,
      z,
      qx: 0,
      qy: 0,
      qz: Math.sin(angle * 0.5),
      qw: Math.cos(angle * 0.5),
      score
    };
  }

  async function analyzeFrame(frame, token) {
    const candidates = createCandidates(frame);
    const bestResults = new Map();

    state.candidateCount = candidates.length;

    for (let i = 0; i < candidates.length; i++) {
      if (!scanning || token !== scanToken)
        return [];

      const candidate = candidates[i];

      let bestID = -1;
      let bestError = Infinity;
      let secondError = Infinity;

      for (const target of targets) {
        const coarseError = compareCandidate(
          frame,
          candidate,
          target.coarse,
          config.coarseErrorLimit
        );

        if (coarseError > config.coarseErrorLimit)
          continue;

        const fineError = compareCandidate(
          frame,
          candidate,
          target.fine,
          config.maximumMatchError
        );

        if (fineError < bestError) {
          secondError = bestError;
          bestError = fineError;
          bestID = target.id;
        }
        else if (fineError < secondError) {
          secondError = fineError;
        }
      }

      if (bestID > 0 &&
          bestError <= config.maximumMatchError &&
          secondError - bestError >= config.minimumMatchMargin)
      {
        const result = {
          ...candidate,
          id: bestID,
          error: bestError,
          score: 1 - bestError
        };

        const old = bestResults.get(bestID);

        if (!old || result.error < old.error)
          bestResults.set(bestID, result);
      }

      if (i % 24 === 0)
        await delay(0);
    }

    const sorted = [...bestResults.values()].sort(
      (a, b) => a.error - b.error
    );

    const selected = [];

    for (const candidate of sorted) {
      if (selected.some(existing =>
        rectangleOverlap(existing, candidate) > 0.4))
        continue;

      selected.push(candidate);

      if (selected.length >= config.maximumDetections)
        break;
    }

    return selected;
  }

  function publishDetections(results, frame) {
    const now = performance.now();
    state.detections = results.map(r => r.id);

    for (const result of results) {
      const pose = estimatePose(
        result,
        frame,
        result.id,
        result.score
      );

      sendToUnity(pose);
      lastDetected.set(result.id, now);
    }

    for (let id = 1; id <= 8; id++) {
      if (state.detections.includes(id))
        continue;

      const last = lastDetected.get(id);

      if (last !== undefined &&
          now - last > config.detectionHoldMs)
      {
        sendToUnity({
          patternID: id,
          visible: false
        });

        lastDetected.delete(id);
      }
    }
  }

  async function scanLoop(token) {
    while (scanning && token === scanToken) {
      const start = performance.now();

      try {
        if (!video ||
            video.readyState < 2 ||
            video.videoWidth < 1)
        {
          state.stage = "Waiting for video";
          await delay(300);
          continue;
        }

        state.stage = "Scanning";

        const frame = captureFrame();
        const results = await analyzeFrame(frame, token);

        if (!scanning || token !== scanToken)
          break;

        publishDetections(results, frame);

        state.scanCount++;
        state.lastScanDurationMs =
          Math.round(performance.now() - start);

        state.lastError = "";
      }
      catch (error) {
        state.lastError = String(error);
        state.stage = "Scan error";

        console.error("[ManifestoPattern]", error);
      }

      await delay(config.scanIntervalMs);
    }
  }

  async function start() {
    await initialize();

    if (scanning)
      return;

    scanning = true;
    scanToken++;

    state.scanning = true;
    state.stage = "Scanning";

    const token = scanToken;
    scanLoop(token);

    log("Canvas scanner started.");
  }

  function stop() {
    scanning = false;
    scanToken++;

    state.scanning = false;
    state.stage = initialized ? "Paused" : "Not started";

    for (const id of lastDetected.keys()) {
      sendToUnity({
        patternID: id,
        visible: false
      });
    }

    lastDetected.clear();
    state.detections = [];
  }

  async function restart() {
    stop();
    await delay(50);
    await start();
  }

  window.ManifestoPatternTracker = {
    config,
    state,
    start,
    stop,
    restart
  };

  state.stage = "Script loaded";
})();

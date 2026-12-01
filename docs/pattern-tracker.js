
(() => {
  "use strict";

  const config = {
    patternFolder: "./patterns/",
    patternCount: 8,
    printedWidthsMeters: [
      0.10, 0.10, 0.10, 0.10,
      0.10, 0.10, 0.10, 0.10
      0.15, 0.15, 0.15, 0.15,
      0.15, 0.15, 0.15, 0.15
    ],
    targetWidth: 48,
    targetHeight: 96,
    scanWidth: 240,
    scanIntervalMs: 1200,
    maxCandidates: 4,
    maxContoursToInspect: 180,
    minimumAreaRatio: 0.035,
    maximumMatchError: 0.27,
    minimumMatchMargin: 0,
    verticalFovDegrees: 60,
    mirrorVideo: false,
    unityObject: "PatternTrackingSystem",
    unityMethod: "ReceivePatternPose",
    manualScanStart: true,
    debug: true
  };

  const state = {
    ready: false,
    opencvReady: false,
    targetsLoaded: 0,
    videoReady: false,
    scanCount: 0,
    candidateCount: 0,
    detections: [],
    lastError: "",
    stage: "Not started",
    scanning: false,
    lastScanDurationMs: 0
  };

  window.ManifestoPatternStatus = state;

  let cv = null;
  let video = null;
  let canvas = null;
  let context = null;
  let targets = [];
  let initialized = false;
  let initializing = null;
  let scanning = false;
  let scanTimer = null;
  let scanBusy = false;

  const lastSeen = new Map();

  function log(...args) {
    if (config.debug)
      console.log("[PatternTracker]", ...args);
  }

  function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function waitForOpenCV() {
    state.stage = "Initializing OpenCV";

    for (let i = 0; i < 300; i++) {
      let module = window.cv;

      if (module && typeof module.then === "function")
        module = await module;

      if (module &&
          typeof module.Mat === "function" &&
          typeof module.findContours === "function" &&
          typeof module.getPerspectiveTransform === "function") {
        return module;
      }

      await delay(100);
    }

    throw new Error("OpenCV initialization timeout");
  }

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const image = new Image();

      image.onload = () => resolve(image);
      image.onerror = () =>
        reject(new Error("Cannot load: " + url));

      image.src = url;
    });
  }

  async function loadTargets() {
    state.stage = "Loading PNG patterns";

    const targetCanvas = document.createElement("canvas");
    targetCanvas.width = config.targetWidth;
    targetCanvas.height = config.targetHeight;

    const ctx = targetCanvas.getContext("2d", {
      willReadFrequently: true
    });

    const result = [];

    for (let id = 1; id <= config.patternCount; id++) {
      const image = await loadImage(
        config.patternFolder + "Page_" + id + ".png"
      );

      ctx.clearRect(
        0, 0,
        config.targetWidth,
        config.targetHeight
      );

      ctx.drawImage(
        image, 0, 0,
        config.targetWidth,
        config.targetHeight
      );

      const pixels = ctx.getImageData(
        0, 0,
        config.targetWidth,
        config.targetHeight
      ).data;

      result.push({
        id,
        pixels: new Uint8ClampedArray(pixels)
      });

      state.targetsLoaded = result.length;
      await delay(0);
    }

    targets = result;
  }

  function findVideo() {
    const preferred = document.getElementById("camera");

    if (preferred &&
        preferred.videoWidth > 0 &&
        preferred.videoHeight > 0 &&
        preferred.readyState >= 2) {
      return preferred;
    }

    return [...document.querySelectorAll("video")].find(v =>
      v.videoWidth > 0 &&
      v.videoHeight > 0 &&
      v.readyState >= 2
    ) || null;
  }

  async function waitForVideo() {
    state.stage = "Waiting for camera";

    for (let i = 0; i < 120; i++) {
      const found = findVideo();

      if (found)
        return found;

      await delay(250);
    }

    throw new Error("Camera video is not available");
  }

  function sendToUnity(pose) {
    const unity = window.ARFishingUnity;

    if (!unity ||
        typeof unity.SendMessage !== "function")
      return;

    try {
      unity.SendMessage(
        config.unityObject,
        config.unityMethod,
        JSON.stringify(pose)
      );
    }
    catch (error) {
      state.lastError = "Unity message: " + error;
    }
  }

  function distance(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function area(points) {
    let result = 0;

    for (let i = 0; i < 4; i++) {
      const a = points[i];
      const b = points[(i + 1) % 4];

      result += a.x * b.y - b.x * a.y;
    }

    return Math.abs(result) * 0.5;
  }

  function orderCorners(points) {
    const sums = points.map(p => p.x + p.y);
    const diffs = points.map(p => p.x - p.y);

    const indices = [
      sums.indexOf(Math.min(...sums)),
      diffs.indexOf(Math.max(...diffs)),
      sums.indexOf(Math.max(...sums)),
      diffs.indexOf(Math.min(...diffs))
    ];

    if (new Set(indices).size !== 4)
      return null;

    return indices.map(i => points[i]);
  }

  function findCandidates(gray) {
    const edges = new cv.Mat();
    const contours = new cv.MatVector();
    const hierarchy = new cv.Mat();

    const result = [];

    try {
      cv.Canny(gray, edges, 75, 160);

      cv.findContours(
        edges,
        contours,
        hierarchy,
        cv.RETR_EXTERNAL,
        cv.CHAIN_APPROX_SIMPLE
      );

      const limit = Math.min(
        contours.size(),
        config.maxContoursToInspect
      );

      for (let i = 0; i < limit; i++) {
        const contour = contours.get(i);
        const approx = new cv.Mat();

        try {
          const contourArea = cv.contourArea(contour);

          if (contourArea <
              gray.cols * gray.rows *
              config.minimumAreaRatio)
            continue;

          const perimeter = cv.arcLength(contour, true);

          cv.approxPolyDP(
            contour,
            approx,
            perimeter * 0.025,
            true
          );

          if (approx.rows !== 4 ||
              !cv.isContourConvex(approx))
            continue;

          const points = [];

          for (let j = 0; j < 4; j++) {
            const p = approx.intPtr(j, 0);
            points.push({ x: p[0], y: p[1] });
          }

          const corners = orderCorners(points);

          if (!corners)
            continue;

          const w = (
            distance(corners[0], corners[1]) +
            distance(corners[2], corners[3])
          ) * 0.5;

          const h = (
            distance(corners[1], corners[2]) +
            distance(corners[3], corners[0])
          ) * 0.5;

          if (w < 12 || h < 20)
            continue;

          const aspect = h / w;

          if (aspect < 0.6 || aspect > 5.5)
            continue;

          result.push({
            corners,
            area: area(corners)
          });
        }
        finally {
          approx.delete();
          contour.delete();
        }
      }
    }
    finally {
      edges.delete();
      contours.delete();
      hierarchy.delete();
    }

    result.sort((a, b) => b.area - a.area);

    const unique = [];

    for (const candidate of result) {
      const center = {
        x: candidate.corners.reduce(
          (sum, p) => sum + p.x, 0
        ) / 4,
        y: candidate.corners.reduce(
          (sum, p) => sum + p.y, 0
        ) / 4
      };

      if (unique.some(old =>
        distance(old.center, center) < 12 &&
        Math.abs(old.area - candidate.area) /
        Math.max(old.area, candidate.area) < 0.25
      )) continue;

      unique.push({ ...candidate, center });

      if (unique.length >= config.maxCandidates)
        break;
    }

    return unique;
  }

  function warpCandidate(source, corners) {
    const w = config.targetWidth;
    const h = config.targetHeight;

    const from = cv.matFromArray(
      4, 1, cv.CV_32FC2,
      corners.flatMap(p => [p.x, p.y])
    );

    const to = cv.matFromArray(
      4, 1, cv.CV_32FC2,
      [
        0, 0,
        w - 1, 0,
        w - 1, h - 1,
        0, h - 1
      ]
    );

    const H = cv.getPerspectiveTransform(from, to);
    const output = new cv.Mat();

    try {
      cv.warpPerspective(
        source,
        output,
        H,
        new cv.Size(w, h),
        cv.INTER_LINEAR,
        cv.BORDER_CONSTANT,
        new cv.Scalar()
      );

      return new Uint8ClampedArray(output.data);
    }
    finally {
      output.delete();
      H.delete();
      from.delete();
      to.delete();
    }
  }

  function comparePixels(a, b, flipped) {
    const w = config.targetWidth;
    const h = config.targetHeight;

    let total = 0;
    let count = 0;

    for (let y = 3; y < h - 3; y += 3) {
      for (let x = 3; x < w - 3; x += 3) {
        const i = (y * w + x) * 4;

        const tx = flipped ? w - 1 - x : x;
        const ty = flipped ? h - 1 - y : y;
        const j = (ty * w + tx) * 4;

        total += Math.abs(a[i] - b[j]);
        total += Math.abs(a[i + 1] - b[j + 1]);
        total += Math.abs(a[i + 2] - b[j + 2]);
        count += 3;
      }
    }

    return total / Math.max(1, count * 255);
  }

  function classify(pixels) {
    let best = null;
    let secondBest = Infinity;

    for (const target of targets) {
      for (const flipped of [false, true]) {
        const error = comparePixels(
          pixels,
          target.pixels,
          flipped
        );

        if (!best || error < best.error) {
          secondBest = best ? best.error : Infinity;
          best = {
            id: target.id,
            error,
            flipped
          };
        }
        else if (error < secondBest) {
          secondBest = error;
        }
      }
    }

    if (!best ||
        best.error > config.maximumMatchError ||
        secondBest - best.error <
          config.minimumMatchMargin)
      return null;

    return {
      id: best.id,
      score: 1 - best.error,
      flipped: best.flipped
    };
  }

  function dot(a, b) {
    return a[0] * b[0] +
      a[1] * b[1] +
      a[2] * b[2];
  }

  function multiply(a, value) {
    return a.map(x => x * value);
  }

  function normalize(a) {
    const length = Math.sqrt(dot(a, a));

    return length > 1e-9
      ? multiply(a, 1 / length)
      : null;
  }

  function cross(a, b) {
    return [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0]
    ];
  }

  function quaternionFromAxes(x, y, z) {
    const m00 = x[0], m01 = y[0], m02 = z[0];
    const m10 = x[1], m11 = y[1], m12 = z[1];
    const m20 = x[2], m21 = y[2], m22 = z[2];

    let qx, qy, qz, qw;
    const trace = m00 + m11 + m22;

    if (trace > 0) {
      const s = Math.sqrt(trace + 1) * 2;
      qw = 0.25 * s;
      qx = (m21 - m12) / s;
      qy = (m02 - m20) / s;
      qz = (m10 - m01) / s;
    }
    else if (m00 > m11 && m00 > m22) {
      const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
      qw = (m21 - m12) / s;
      qx = 0.25 * s;
      qy = (m01 + m10) / s;
      qz = (m02 + m20) / s;
    }
    else if (m11 > m22) {
      const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
      qw = (m02 - m20) / s;
      qx = (m01 + m10) / s;
      qy = 0.25 * s;
      qz = (m12 + m21) / s;
    }
    else {
      const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
      qw = (m10 - m01) / s;
      qx = (m02 + m20) / s;
      qy = (m12 + m21) / s;
      qz = 0.25 * s;
    }

    return { qx, qy, qz, qw };
  }

  function estimatePose(corners, id, score) {
    const width = config.printedWidthsMeters[id - 1];
    const halfW = width * 0.5;
    const halfH = width;

    const from = cv.matFromArray(
      4, 1, cv.CV_32FC2,
      [
        -halfW, halfH,
         halfW, halfH,
         halfW, -halfH,
        -halfW, -halfH
      ]
    );

    const to = cv.matFromArray(
      4, 1, cv.CV_32FC2,
      corners.flatMap(p => [p.x, p.y])
    );

    const H = cv.getPerspectiveTransform(from, to);

    try {
      const m = H.data64F;

      if (!m || m.length !== 9)
        return null;

      const fy = canvas.height / (
        2 * Math.tan(
          config.verticalFovDegrees *
          Math.PI / 360
        )
      );

      const fx = fy;
      const cx = canvas.width * 0.5;
      const cy = canvas.height * 0.5;

      function column(j) {
        const u = m[j];
        const v = m[3 + j];
        const d = m[6 + j];

        return [
          (u - cx * d) / fx,
          (v - cy * d) / fy,
          d
        ];
      }

      const a = column(0);
      const b = column(1);
      const c = column(2);

      const na = Math.sqrt(dot(a, a));
      const nb = Math.sqrt(dot(b, b));

      if (na < 1e-8 || nb < 1e-8)
        return null;

      const lambda = 2 / (na + nb);
      const sign = c[2] < 0 ? -1 : 1;

      const r1 = normalize(
        multiply(a, lambda * sign)
      );

      const r2raw = multiply(b, lambda * sign);

      if (!r1)
        return null;

      const projection = dot(r2raw, r1);

      const r2 = normalize(
        r2raw.map(
          (value, i) => value - projection * r1[i]
        )
      );

      if (!r2)
        return null;

      const r3 = normalize(cross(r1, r2));

      if (!r3)
        return null;

      const t = multiply(c, lambda * sign);

      if (!Number.isFinite(t[2]) ||
          t[2] <= 0 || t[2] > 8)
        return null;

      const ux = [r1[0], -r1[1], r1[2]];
      const uy = [r2[0], -r2[1], r2[2]];
      const uz = normalize(cross(ux, uy));

      if (!uz)
        return null;

      return {
        patternID: id,
        visible: true,
        x: t[0],
        y: -t[1],
        z: t[2],
        ...quaternionFromAxes(ux, uy, uz),
        score
      };
    }
    finally {
      H.delete();
      from.delete();
      to.delete();
    }
  }

  function analyzeFrame() {
    const source = cv.imread(canvas);
    const gray = new cv.Mat();

    try {
      cv.cvtColor(
        source,
        gray,
        cv.COLOR_RGBA2GRAY
      );

      const candidates = findCandidates(gray);
      const found = new Map();

      state.candidateCount = candidates.length;
      state.scanCount++;

      for (const candidate of candidates) {
        const pixels = warpCandidate(
          source,
          candidate.corners
        );

        const match = classify(pixels);

        if (!match)
          continue;

        const corners = match.flipped
          ? [
              candidate.corners[2],
              candidate.corners[3],
              candidate.corners[0],
              candidate.corners[1]
            ]
          : candidate.corners;

        const pose = estimatePose(
          corners,
          match.id,
          match.score
        );

        if (!pose)
          continue;

        const old = found.get(match.id);

        if (!old || old.score < pose.score)
          found.set(match.id, pose);
      }

      const now = performance.now();
      state.detections = [...found.keys()];

      for (const [id, pose] of found) {
        sendToUnity(pose);
        lastSeen.set(id, now);
      }

      for (let id = 1; id <= 8; id++) {
        if (found.has(id))
          continue;

        const previous = lastSeen.get(id);

        if (previous !== undefined &&
            now - previous > 1800) {
          sendToUnity({
            patternID: id,
            visible: false
          });

          lastSeen.delete(id);
        }
      }
    }
    finally {
      source.delete();
      gray.delete();
    }
  }

  function captureFrame() {
    const factor = Math.min(
      1,
      config.scanWidth / video.videoWidth
    );

    const w = Math.max(
      1, Math.round(video.videoWidth * factor)
    );

    const h = Math.max(
      1, Math.round(video.videoHeight * factor)
    );

    if (canvas.width !== w)
      canvas.width = w;

    if (canvas.height !== h)
      canvas.height = h;

    context.save();

    if (config.mirrorVideo) {
      context.translate(w, 0);
      context.scale(-1, 1);
    }

    context.drawImage(
      video, 0, 0, w, h
    );

    context.restore();
  }

  function scheduleNextScan() {
    if (!scanning)
      return;

    scanTimer = setTimeout(
      scanOnce,
      config.scanIntervalMs
    );
  }

  function scanOnce() {
    if (!scanning || scanBusy)
      return;

    if (!video ||
        video.readyState < 2 ||
        video.videoWidth < 1) {
      scheduleNextScan();
      return;
    }

    scanBusy = true;
    state.stage = "Scanning";

    const startTime = performance.now();

    try {
      captureFrame();
      analyzeFrame();

      state.lastScanDurationMs =
        Math.round(performance.now() - startTime);

      state.lastError = "";

      if (state.lastScanDurationMs > 200)
        log("Slow scan:", state.lastScanDurationMs, "ms");
    }
    catch (error) {
      state.lastError = String(error);
      state.stage = "Scan error";
      console.error("[PatternTracker]", error);
    }
    finally {
      scanBusy = false;
      scheduleNextScan();
    }
  }

  async function initialize() {
    if (initialized)
      return;

    if (initializing)
      return initializing;

    initializing = (async () => {
      state.stage = "Initializing OpenCV";
      state.lastError = "";

      cv = await waitForOpenCV();
      state.opencvReady = true;

      await delay(100);

      await loadTargets();

      canvas = document.createElement("canvas");

      context = canvas.getContext("2d", {
        willReadFrequently: true
      });

      if (!context)
        throw new Error("Cannot create scan canvas");

      video = await waitForVideo();
      state.videoReady = true;

      initialized = true;
      state.ready = true;
      state.stage = "Ready - scan paused";

      log("Initialized. 8 PNG targets ready.");
    })();

    try {
      await initializing;
    }
    catch (error) {
      state.lastError = String(error);
      state.stage = "Initialization failed";
      console.error("[PatternTracker]", error);
      throw error;
    }
    finally {
      initializing = null;
    }
  }

  async function start() {
    await initialize();

    if (config.manualScanStart) {
      state.stage = "Ready - press Restart Scan";
      return;
    }

    beginScanning();
  }

  function beginScanning() {
    if (!initialized || scanning)
      return;

    scanning = true;
    state.scanning = true;
    state.stage = "Scanning";

    clearTimeout(scanTimer);
    scheduleNextScan();

    log("Low-load scanning enabled.");
  }

  function stop() {
    scanning = false;
    state.scanning = false;
    state.stage = initialized ? "Paused" : "Not started";

    clearTimeout(scanTimer);
    scanTimer = null;

    for (const id of lastSeen.keys()) {
      sendToUnity({
        patternID: id,
        visible: false
      });
    }

    lastSeen.clear();
    state.detections = [];
  }

  async function restart() {
    if (!initialized) {
      await initialize();
    }

    stop();
    await delay(100);
    beginScanning();
  }

  window.ManifestoPatternTracker = {
    config,
    start,
    stop,
    restart,
    beginScanning
  };

  state.stage = "Script loaded";
})();

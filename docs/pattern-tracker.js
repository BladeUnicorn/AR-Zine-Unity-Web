
(() => {
  "use strict";

  const config = {
    patternFolder: "./patterns/",
    patternExtension: ".png",
    patternCount: 8,

    targetWidth: 64,
    targetHeight: 128,

    scanWidth: 480,
    scanIntervalMs: 300,
    minimumAreaRatio: 0.025,
    maximumAreaRatio: 0.95,
    minimumAspect: 0.65,
    maximumAspect: 5.5,

    maximumMatchError: 0.25,
    minimumMatchMargin: 0.025,

    printedWidthsMeters: [
      0.10, 0.10, 0.10, 0.10,
      0.10, 0.10, 0.10, 0.10
    ],

    verticalFovDegrees: 60,
    mirrorVideo: false,

    unityObject: "PatternTrackingSystem",
    unityMethod: "ReceivePatternPose",

    maxCandidates: 24,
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
    lastError: ""
  };

  window.ManifestoPatternStatus = state;

  let cv = null;
  let video = null;
  let canvas = null;
  let context = null;
  let targets = [];
  let running = false;
  let lastScan = 0;
  let lastSent = new Map();

  function log(...args) {
    if (config.debug)
      console.log("[ManifestoPattern]", ...args);
  }

  function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function waitForOpenCV() {
    for (let attempt = 0; attempt < 200; attempt++) {
      let module = window.cv;

      if (module && typeof module.then === "function")
        module = await module;

      if (module && typeof module.Mat === "function" &&
          typeof module.findContours === "function" &&
          typeof module.getPerspectiveTransform === "function") {
        return module;
      }

      await delay(100);
    }

    throw new Error("OpenCV.js initialization timeout");
  }

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const image = new Image();

      image.onload = () => resolve(image);
      image.onerror = () => reject(
        new Error("Cannot load pattern: " + url)
      );

      image.src = url;
    });
  }

  async function loadTargets() {
    const imageCanvas = document.createElement("canvas");

    imageCanvas.width = config.targetWidth;
    imageCanvas.height = config.targetHeight;

    const imageContext = imageCanvas.getContext("2d", {
      willReadFrequently: true
    });

    targets = [];

    for (let id = 1; id <= config.patternCount; id++) {
      const filename =
        "Page_" + id + config.patternExtension;

      const image = await loadImage(
        config.patternFolder + filename
      );

      imageContext.clearRect(
        0, 0,
        config.targetWidth,
        config.targetHeight
      );

      imageContext.drawImage(
        image, 0, 0,
        config.targetWidth,
        config.targetHeight
      );

      const pixels = imageContext.getImageData(
        0, 0,
        config.targetWidth,
        config.targetHeight
      ).data;

      targets.push({
        id,
        pixels: new Uint8ClampedArray(pixels)
      });

      state.targetsLoaded = targets.length;
      log("Loaded", filename);
    }
  }

  function findVideo() {
    const all = document.querySelectorAll("video");

    for (const v of all) {
      if (v.readyState >= 2 &&
          v.videoWidth > 0 &&
          v.videoHeight > 0) {
        return v;
      }
    }

    return null;
  }

  async function waitForVideo() {
    for (;;) {
      const found = findVideo();

      if (found)
        return found;

      if (!running)
        throw new Error("Tracker stopped");

      await delay(250);
    }
  }

  function getUnity() {
    const unity = window.ARFishingUnity;

    if (unity &&
        typeof unity.SendMessage === "function") {
      return unity;
    }

    return null;
  }

  function sendPose(pose) {
    const unity = getUnity();

    if (!unity)
      return false;

    unity.SendMessage(
      config.unityObject,
      config.unityMethod,
      JSON.stringify(pose)
    );

    return true;
  }

  function distance(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function polygonArea(points) {
    let value = 0;

    for (let i = 0; i < 4; i++) {
      const a = points[i];
      const b = points[(i + 1) % 4];

      value += a.x * b.y - b.x * a.y;
    }

    return Math.abs(value) * 0.5;
  }

  function orderCorners(points) {
    const sums = points.map(p => p.x + p.y);
    const differences = points.map(p => p.x - p.y);

    const indices = [
      sums.indexOf(Math.min(...sums)),
      differences.indexOf(Math.max(...differences)),
      sums.indexOf(Math.max(...sums)),
      differences.indexOf(Math.min(...differences))
    ];

    if (new Set(indices).size !== 4)
      return null;

    return indices.map(i => points[i]);
  }

  function isCandidate(points, width, height) {
    const area = polygonArea(points);
    const areaRatio = area / (width * height);

    if (areaRatio < config.minimumAreaRatio ||
        areaRatio > config.maximumAreaRatio)
      return false;

    const top = distance(points[0], points[1]);
    const bottom = distance(points[3], points[2]);
    const left = distance(points[0], points[3]);
    const right = distance(points[1], points[2]);

    const w = (top + bottom) * 0.5;
    const h = (left + right) * 0.5;

    if (w < 18 || h < 25)
      return false;

    const ratio = h / w;

    return ratio >= config.minimumAspect &&
      ratio <= config.maximumAspect;
  }

  function getCandidates(gray) {
    const blurred = new cv.Mat();
    const edges = new cv.Mat();
    const hierarchy = new cv.Mat();
    const contours = new cv.MatVector();

    const kernel = cv.getStructuringElement(
      cv.MORPH_RECT,
      new cv.Size(5, 5)
    );

    const raw = [];

    try {
      cv.GaussianBlur(
        gray, blurred,
        new cv.Size(5, 5),
        0, 0,
        cv.BORDER_DEFAULT
      );

      cv.Canny(blurred, edges, 50, 140);

      cv.morphologyEx(
        edges, edges,
        cv.MORPH_CLOSE,
        kernel
      );

      cv.findContours(
        edges, contours, hierarchy,
        cv.RETR_LIST,
        cv.CHAIN_APPROX_SIMPLE
      );

      for (let i = 0; i < contours.size(); i++) {
        const contour = contours.get(i);
        const approx = new cv.Mat();

        try {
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

          const ordered = orderCorners(points);

          if (!ordered ||
              !isCandidate(
                ordered,
                gray.cols,
                gray.rows
              ))
            continue;

          raw.push({
            corners: ordered,
            area: polygonArea(ordered)
          });
        }
        finally {
          contour.delete();
          approx.delete();
        }
      }
    }
    finally {
      blurred.delete();
      edges.delete();
      hierarchy.delete();
      contours.delete();
      kernel.delete();
    }

    raw.sort((a, b) => b.area - a.area);

    const unique = [];

    for (const item of raw) {
      const center = {
        x: item.corners.reduce(
          (sum, p) => sum + p.x, 0
        ) / 4,
        y: item.corners.reduce(
          (sum, p) => sum + p.y, 0
        ) / 4
      };

      const duplicate = unique.some(previous => {
        const near = distance(
          center,
          previous.center
        ) < 18;

        const similarArea =
          Math.abs(item.area - previous.area) /
          Math.max(item.area, previous.area) < 0.20;

        return near && similarArea;
      });

      if (duplicate)
        continue;

      unique.push({ ...item, center });

      if (unique.length >= config.maxCandidates)
        break;
    }

    return unique;
  }

  function warpImage(source, corners) {
    const w = config.targetWidth;
    const h = config.targetHeight;

    const sourcePoints = cv.matFromArray(
      4, 1, cv.CV_32FC2,
      corners.flatMap(p => [p.x, p.y])
    );

    const destinationPoints = cv.matFromArray(
      4, 1, cv.CV_32FC2,
      [
        0, 0,
        w - 1, 0,
        w - 1, h - 1,
        0, h - 1
      ]
    );

    const transform = cv.getPerspectiveTransform(
      sourcePoints,
      destinationPoints
    );

    const output = new cv.Mat();

    try {
      cv.warpPerspective(
        source,
        output,
        transform,
        new cv.Size(w, h),
        cv.INTER_LINEAR,
        cv.BORDER_CONSTANT,
        new cv.Scalar()
      );

      return new Uint8ClampedArray(output.data);
    }
    finally {
      sourcePoints.delete();
      destinationPoints.delete();
      transform.delete();
      output.delete();
    }
  }

  function pixelError(a, b, rotate180) {
    const w = config.targetWidth;
    const h = config.targetHeight;
    let total = 0;
    let count = 0;

    for (let y = 4; y < h - 4; y += 3) {
      for (let x = 4; x < w - 4; x += 3) {
        const i = (y * w + x) * 4;

        const tx = rotate180 ? w - 1 - x : x;
        const ty = rotate180 ? h - 1 - y : y;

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
    let secondError = Infinity;

    for (const target of targets) {
      for (const flipped of [false, true]) {
        const error = pixelError(
          pixels,
          target.pixels,
          flipped
        );

        if (!best || error < best.error) {
          secondError = best ? best.error : Infinity;

          best = {
            id: target.id,
            error,
            flipped
          };
        }
        else if (error < secondError) {
          secondError = error;
        }
      }
    }

    if (!best ||
        best.error > config.maximumMatchError)
      return null;

    return {
      patternID: best.id,
      score: 1 - best.error,
      flipped: best.flipped,
      margin: secondError - best.error
    };
  }

  function dot(a, b) {
    return a[0] * b[0] +
      a[1] * b[1] +
      a[2] * b[2];
  }

  function multiply(a, factor) {
    return a.map(v => v * factor);
  }

  function subtract(a, b) {
    return a.map((v, i) => v - b[i]);
  }

  function normalize(a) {
    const size = Math.sqrt(dot(a, a));

    if (size < 1e-9)
      return null;

    return multiply(a, 1 / size);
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
      const s = Math.sqrt(
        1 + m00 - m11 - m22
      ) * 2;

      qw = (m21 - m12) / s;
      qx = 0.25 * s;
      qy = (m01 + m10) / s;
      qz = (m02 + m20) / s;
    }
    else if (m11 > m22) {
      const s = Math.sqrt(
        1 + m11 - m00 - m22
      ) * 2;

      qw = (m02 - m20) / s;
      qx = (m01 + m10) / s;
      qy = 0.25 * s;
      qz = (m12 + m21) / s;
    }
    else {
      const s = Math.sqrt(
        1 + m22 - m00 - m11
      ) * 2;

      qw = (m10 - m01) / s;
      qx = (m02 + m20) / s;
      qy = (m12 + m21) / s;
      qz = 0.25 * s;
    }

    return { qx, qy, qz, qw };
  }

  function estimatePose(corners, id, score) {
    const width = config.printedWidthsMeters[id - 1];
    const halfWidth = width * 0.5;
    const halfHeight = width;

    const worldPoints = cv.matFromArray(
      4, 1, cv.CV_32FC2,
      [
        -halfWidth, halfHeight,
        halfWidth, halfHeight,
        halfWidth, -halfHeight,
        -halfWidth, -halfHeight
      ]
    );

    const imagePoints = cv.matFromArray(
      4, 1, cv.CV_32FC2,
      corners.flatMap(p => [p.x, p.y])
    );

    const H = cv.getPerspectiveTransform(
      worldPoints,
      imagePoints
    );

    try {
      const m = H.data64F.length === 9
        ? H.data64F
        : H.data32F;

      const fov =
        config.verticalFovDegrees * Math.PI / 180;

      const fy = canvas.height /
        (2 * Math.tan(fov * 0.5));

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

      if (na < 1e-9 || nb < 1e-9)
        return null;

      const lambda = 2 / (na + nb);
      const sign = c[2] < 0 ? -1 : 1;

      const r1 = normalize(
        multiply(a, lambda * sign)
      );

      const rawR2 = multiply(
        b, lambda * sign
      );

      if (!r1)
        return null;

      const r2 = normalize(
        subtract(
          rawR2,
          multiply(r1, dot(r1, rawR2))
        )
      );

      if (!r2)
        return null;

      const r3 = normalize(cross(r1, r2));

      if (!r3)
        return null;

      const translation = multiply(
        c, lambda * sign
      );

      if (!Number.isFinite(translation[2]) ||
          translation[2] <= 0 ||
          translation[2] > 8)
        return null;

      const ux = [r1[0], -r1[1], r1[2]];
      const uy = [r2[0], -r2[1], r2[2]];
      const uz = normalize(cross(ux, uy));

      if (!uz)
        return null;

      return {
        patternID: id,
        visible: true,
        x: translation[0],
        y: -translation[1],
        z: translation[2],
        ...quaternionFromAxes(ux, uy, uz),
        score
      };
    }
    finally {
      worldPoints.delete();
      imagePoints.delete();
      H.delete();
    }
  }

  function scan() {
    const source = cv.imread(canvas);
    const gray = new cv.Mat();

    try {
      cv.cvtColor(
        source, gray,
        cv.COLOR_RGBA2GRAY
      );

      const candidates = getCandidates(gray);
      const found = new Map();

      state.candidateCount = candidates.length;
      state.scanCount++;

      for (const candidate of candidates) {
        const pixels = warpImage(
          source,
          candidate.corners
        );

        const match = classify(pixels);

        if (!match)
          continue;

        if (match.margin <
            config.minimumMatchMargin)
          continue;

        let corners = candidate.corners;

        if (match.flipped) {
          corners = [
            corners[2],
            corners[3],
            corners[0],
            corners[1]
          ];
        }

        const pose = estimatePose(
          corners,
          match.patternID,
          match.score
        );

        if (!pose)
          continue;

        const previous = found.get(match.patternID);

        if (!previous ||
            previous.score < pose.score) {
          found.set(match.patternID, pose);
        }
      }

      const now = performance.now();
      state.detections = [...found.keys()];

      for (const [id, pose] of found) {
        sendPose(pose);
        lastSent.set(id, now);
      }

      for (let id = 1; id <= 8; id++) {
        if (found.has(id))
          continue;

        const previous = lastSent.get(id);

        if (previous !== undefined &&
            now - previous > 550) {
          sendPose({
            patternID: id,
            visible: false
          });

          lastSent.delete(id);
        }
      }
    }
    finally {
      source.delete();
      gray.delete();
    }
  }

  function drawVideoFrame() {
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
      video, 0, 0, width, height
    );

    context.restore();
  }

  function frame(timestamp) {
    if (!running)
      return;

    requestAnimationFrame(frame);

    if (!video || video.readyState < 2)
      return;

    if (timestamp - lastScan <
        config.scanIntervalMs)
      return;

    lastScan = timestamp;

    try {
      drawVideoFrame();
      scan();
      state.lastError = "";
    }
    catch (e) {
      state.lastError = String(e);
      console.error("[ManifestoPattern] Scan:", e);
    }
  }

  async function start() {
    if (running)
      return;

    running = true;

    try {
      cv = await waitForOpenCV();
      state.opencvReady = true;

      await loadTargets();

      canvas = document.createElement("canvas");
      context = canvas.getContext("2d", {
        willReadFrequently: true
      });

      video = await waitForVideo();

      state.videoReady = true;
      state.ready = true;

      log("Ready. PNG targets:", targets.length);
      requestAnimationFrame(frame);
    }
    catch (e) {
      state.lastError = String(e);
      running = false;
      console.error("[ManifestoPattern] Initialization:", e);
    }
  }

  window.ManifestoPatternTracker = {
    config,
    start,
    stop() {
      running = false;
      state.ready = false;
    },
    restart() {
      running = false;
      state.ready = false;
      setTimeout(start, 100);
    }
  };

  if (document.readyState === "loading") {
    document.addEventListener(
      "DOMContentLoaded", start,
      { once: true }
    );
  }
  else {
    start();
  }
})();

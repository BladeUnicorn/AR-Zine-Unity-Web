
(() => {
  "use strict";

  const config = {
    patternFolder: "./patterns/",
    patternCount: 8,
    printedWidthMeters: 0.10,
    printedHeightMeters: 0.20,

    scanWidth: 192,
    scanIntervalMs: 950,
    portraitWidths: [28, 40, 56, 80, 108],
    landscapeHeights: [28, 40, 56, 76],
    positionStepFactor: 0.45,

    sampleColumns: 9,
    sampleRows: 18,

    maximumColorError: 0.19,
    minimumColorCoverage: 0.72,
    minimumColorFraction: 0.12,
    minimumConfidenceMargin: 0.025,

    confirmationFrames: 2,
    lostTimeoutMs: 2800,
    maxDetectedPatterns: 8,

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
    lastError: "",
    bestMatch: "None"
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

  const tracks = new Map();

  function log(...args) {
    if (config.debug)
      console.log("[ManifestoPattern]", ...args);
  }

  function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Cannot load " + url));
      img.src = url;
    });
  }

  function colorDistance(a, b) {
    const dr = a[0] - b[0];
    const dg = a[1] - b[1];
    const db = a[2] - b[2];

    return Math.sqrt(dr * dr + dg * dg + db * db) / 441.673;
  }

  function nearestColor(pixel, centers) {
    const d0 = colorDistance(pixel, centers[0]);
    const d1 = colorDistance(pixel, centers[1]);

    return d0 <= d1 ? 0 : 1;
  }

  function createPalette(pixels) {
    const colors = [];

    for (let i = 0; i < pixels.length; i += 52) {
      colors.push([
        pixels[i],
        pixels[i + 1],
        pixels[i + 2]
      ]);
    }

    if (colors.length === 0)
      throw new Error("Empty PNG image");

    let dark = colors[0];
    let bright = colors[0];

    function brightness(c) {
      return c[0] * 0.2126 +
        c[1] * 0.7152 +
        c[2] * 0.0722;
    }

    for (const color of colors) {
      if (brightness(color) < brightness(dark))
        dark = color;

      if (brightness(color) > brightness(bright))
        bright = color;
    }

    let centers = [[...dark], [...bright]];

    for (let iteration = 0; iteration < 10; iteration++) {
      const sums = [
        [0, 0, 0],
        [0, 0, 0]
      ];

      const counts = [0, 0];

      for (const color of colors) {
        const id = nearestColor(color, centers);

        counts[id]++;

        for (let k = 0; k < 3; k++)
          sums[id][k] += color[k];
      }

      for (let id = 0; id < 2; id++) {
        if (!counts[id])
          continue;

        centers[id] = sums[id].map(
          value => value / counts[id]
        );
      }
    }

    const counts = [0, 0];

    for (const color of colors)
      counts[nearestColor(color, centers)]++;

    const fractions = counts.map(
      count => count / colors.length
    );

    return { centers, fractions };
  }

  async function loadTargets() {
    state.stage = "Loading PNG targets";

    const referenceCanvas = document.createElement("canvas");
    referenceCanvas.width = 96;
    referenceCanvas.height = 192;

    const ctx = referenceCanvas.getContext("2d", {
      willReadFrequently: true
    });

    if (!ctx)
      throw new Error("Reference canvas unavailable");

    const loaded = [];

    for (let id = 1; id <= config.patternCount; id++) {
      const image = await loadImage(
        config.patternFolder + "Page_" + id + ".png"
      );

      ctx.clearRect(0, 0, 96, 192);
      ctx.drawImage(image, 0, 0, 96, 192);

      const pixels = ctx.getImageData(
        0, 0, 96, 192
      ).data;

      const palette = createPalette(pixels);

      loaded.push({
        id,
        centers: palette.centers,
        fractions: palette.fractions
      });

      state.targetsLoaded = loaded.length;

      log(
        "Page", id,
        "palette:", palette.centers.map(
          c => c.map(v => Math.round(v))
        )
      );

      await delay(0);
    }

    targets = loaded;
  }

  function findVideo() {
    const v = document.getElementById("camera");

    if (v &&
        v.readyState >= 2 &&
        v.videoWidth > 0 &&
        v.videoHeight > 0)
      return v;

    return null;
  }

  async function waitForVideo() {
    state.stage = "Waiting for camera";

    for (let i = 0; i < 120; i++) {
      const result = findVideo();

      if (result)
        return result;

      await delay(250);
    }

    throw new Error("Camera is not ready");
  }

  async function initialize() {
    if (initialized)
      return;

    if (initializing)
      return initializing;

    initializing = (async () => {
      state.lastError = "";
      state.stage = "Initializing color classifier";

      canvas = document.createElement("canvas");
      context = canvas.getContext("2d", {
        willReadFrequently: true
      });

      if (!context)
        throw new Error("Canvas 2D unavailable");

      await loadTargets();

      video = await waitForVideo();

      state.videoReady = true;
      state.ready = true;
      initialized = true;
      state.stage = "Ready";

      log("Eight PNG color signatures loaded.");
    })();

    try {
      await initializing;
    }
    catch (error) {
      state.lastError = String(error);
      state.stage = "Initialization failed";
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
      state.lastError = "Unity message: " + String(error);
      return false;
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

    context.drawImage(video, 0, 0, w, h);
    context.restore();

    return context.getImageData(
      0, 0, w, h
    );
  }

  function createCandidates(frame) {
    const list = [];

    function append(width, height) {
      if (width > frame.width ||
          height > frame.height)
        return;

      const step = Math.max(
        10,
        Math.round(
          Math.min(width, height) *
          config.positionStepFactor
        )
      );

      for (let y = 0; y <= frame.height - height; y += step) {
        for (let x = 0; x <= frame.width - width; x += step) {
          list.push({ x, y, width, height });
        }
      }
    }

    for (const width of config.portraitWidths)
      append(width, width * 2);

    for (const height of config.landscapeHeights)
      append(height * 2, height);

    return list;
  }

  function sampleRegion(frame, rect) {
    const pixels = frame.data;
    const samples = [];

    const cols = config.sampleColumns;
    const rows = config.sampleRows;

    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const x = Math.min(
          frame.width - 1,
          Math.floor(
            rect.x +
            (col + 0.5) / cols * rect.width
          )
        );

        const y = Math.min(
          frame.height - 1,
          Math.floor(
            rect.y +
            (row + 0.5) / rows * rect.height
          )
        );

        const index = (y * frame.width + x) * 4;

        samples.push([
          pixels[index],
          pixels[index + 1],
          pixels[index + 2]
        ]);
      }
    }

    return samples;
  }

  function scorePalette(samples, target) {
    let totalError = 0;
    let matched = 0;
    const counts = [0, 0];

    for (const color of samples) {
      const d0 = colorDistance(color, target.centers[0]);
      const d1 = colorDistance(color, target.centers[1]);

      const id = d0 <= d1 ? 0 : 1;
      const error = Math.min(d0, d1);

      counts[id]++;
      totalError += error;

      if (error < 0.22)
        matched++;
    }

    const total = Math.max(1, samples.length);
    const fraction0 = counts[0] / total;
    const fraction1 = counts[1] / total;
    const coverage = matched / total;

    if (fraction0 < config.minimumColorFraction ||
        fraction1 < config.minimumColorFraction)
      return null;

    if (coverage < config.minimumColorCoverage)
      return null;

    const averageError = totalError / total;

    const fractionError =
      Math.abs(fraction0 - target.fractions[0]) +
      Math.abs(fraction1 - target.fractions[1]);

    const score = averageError + fractionError * 0.045;

    return {
      score,
      averageError,
      coverage,
      fraction0,
      fraction1
    };
  }

  function classify(samples) {
    const ranked = [];

    for (const target of targets) {
      const result = scorePalette(samples, target);

      if (!result)
        continue;

      ranked.push({
        id: target.id,
        ...result
      });
    }

    ranked.sort((a, b) => a.score - b.score);

    return ranked;
  }

  function overlap(a, b) {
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

  function estimatePose(rect, frame, id, confidence) {
    const fy = frame.height / (
      2 * Math.tan(
        config.verticalFovDegrees * Math.PI / 360
      )
    );

    const fx = fy;
    const portrait = rect.height >= rect.width;

    const shortSidePixels = portrait
      ? rect.width
      : rect.height;

    const z = fx * config.printedWidthMeters /
      Math.max(1, shortSidePixels);

    const centerX = rect.x + rect.width * 0.5;
    const centerY = rect.y + rect.height * 0.5;

    const x =
      (centerX - frame.width * 0.5) * z / fx;

    const y =
      -(centerY - frame.height * 0.5) * z / fy;

    const angle = portrait ? 0 : -Math.PI * 0.5;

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
      score: confidence
    };
  }

  function getTrack(id) {
    if (!tracks.has(id)) {
      tracks.set(id, {
        hits: 0,
        confirmed: false,
        lastSeen: 0,
        lastRect: null,
        bestScore: 1
      });
    }

    return tracks.get(id);
  }

  function sameLocation(a, b) {
    if (!a || !b)
      return true;

    const ax = a.x + a.width * 0.5;
    const ay = a.y + a.height * 0.5;
    const bx = b.x + b.width * 0.5;
    const by = b.y + b.height * 0.5;

    const distance = Math.hypot(ax - bx, ay - by);
    const tolerance = Math.max(
      35,
      Math.min(a.width, a.height) * 0.8
    );

    return distance <= tolerance;
  }

  function publish(results, frame) {
    const now = performance.now();
    const visibleIDs = [];

    for (const result of results) {
      const track = getTrack(result.id);

      if (!sameLocation(track.lastRect, result)) {
        track.hits = 0;
        track.confirmed = false;
      }

      track.hits++;
      track.lastSeen = now;
      track.lastRect = result;
      track.bestScore = result.score;

      if (track.hits < config.confirmationFrames)
        continue;

      track.confirmed = true;
      visibleIDs.push(result.id);

      const confidence = Math.max(
        0,
        Math.min(1, 1 - result.score)
      );

      sendToUnity(
        estimatePose(
          result,
          frame,
          result.id,
          confidence
        )
      );
    }

    for (const [id, track] of tracks) {
      const detectedThisFrame = results.some(
        result => result.id === id
      );

      if (detectedThisFrame)
        continue;

      track.hits = 0;

      if (now - track.lastSeen <
          config.lostTimeoutMs)
        continue;

      if (track.confirmed) {
        sendToUnity({
          patternID: id,
          visible: false
        });
      }

      tracks.delete(id);
    }

    state.detections = [...tracks.entries()]
      .filter(([, track]) => track.confirmed &&
        now - track.lastSeen < config.lostTimeoutMs)
      .map(([id]) => id);

    state.detections.sort((a, b) => a - b);
  }

  async function analyze(frame, token) {
    const candidates = createCandidates(frame);
    const winners = new Map();

    state.candidateCount = candidates.length;
    state.bestMatch = "None";

    let globalBest = null;

    for (let i = 0; i < candidates.length; i++) {
      if (!scanning || token !== scanToken)
        return [];

      const candidate = candidates[i];
      const samples = sampleRegion(frame, candidate);
      const ranking = classify(samples);

      if (ranking.length === 0)
        continue;

      const best = ranking[0];
      const second = ranking.length > 1
        ? ranking[1]
        : null;

      if (!globalBest || best.score < globalBest.score)
        globalBest = { id: best.id, score: best.score };

      if (best.score > config.maximumColorError)
        continue;

      if (second &&
          second.score - best.score <
          config.minimumConfidenceMargin)
        continue;

      const result = {
        ...candidate,
        id: best.id,
        score: best.score,
        coverage: best.coverage
      };

      const previous = winners.get(best.id);

      if (!previous || result.score < previous.score)
        winners.set(best.id, result);

      if (i % 24 === 0)
        await delay(0);
    }

    if (globalBest) {
      state.bestMatch =
        "Page " + globalBest.id +
        " / Error " + globalBest.score.toFixed(3);
    }

    const sorted = [...winners.values()].sort(
      (a, b) => a.score - b.score
    );

    const selected = [];

    for (const result of sorted) {
      if (selected.some(existing =>
        overlap(existing, result) > 0.25))
        continue;

      selected.push(result);

      if (selected.length >= config.maxDetectedPatterns)
        break;
    }

    return selected;
  }

  function captureDebugStatus() {
    if (!config.debug)
      return;

    log(
      "Scan:", state.scanCount,
      "Best:", state.bestMatch,
      "Confirmed:", state.detections
    );
  }

  async function scanLoop(token) {
    while (scanning && token === scanToken) {
      const startTime = performance.now();

      try {
        if (!video ||
            video.readyState < 2 ||
            video.videoWidth < 1) {
          state.stage = "Waiting for video";
          await delay(300);
          continue;
        }

        state.stage = "Scanning";

        const frame = captureFrame();
        const results = await analyze(frame, token);

        if (!scanning || token !== scanToken)
          break;

        publish(results, frame);

        state.scanCount++;
        state.lastScanDurationMs =
          Math.round(performance.now() - startTime);

        state.lastError = "";
        captureDebugStatus();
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

    scanLoop(scanToken);
  }

  function stop() {
    scanning = false;
    scanToken++;

    state.scanning = false;
    state.stage = initialized ? "Paused" : "Not started";

    for (const [id, track] of tracks) {
      if (track.confirmed) {
        sendToUnity({
          patternID: id,
          visible: false
        });
      }
    }

    tracks.clear();
    state.detections = [];
  }

  async function restart() {
    stop();
    await delay(50);
    await start();
  }

  function testPage(id) {
    if (!Number.isInteger(id) || id < 1 || id > 8)
      return;

    const pose = {
      patternID: id,
      visible: true,
      x: 0,
      y: 0,
      z: 0.75,
      qx: 0,
      qy: 0,
      qz: 0,
      qw: 1,
      score: 1
    };

    sendToUnity(pose);
    log("Simulated Page", id);
  }

  window.ManifestoPatternTracker = {
    config,
    state,
    start,
    stop,
    restart,
    testPage,
    getPalettes: () => targets.map(
      target => ({
        id: target.id,
        centers: target.centers,
        fractions: target.fractions
      })
    )
  };

  state.stage = "Script loaded";
})();


(() => {
  "use strict";

  const config = {
    workerUrl: "./apriltag/apriltag-worker.js",
    scanWidth: 480,
    scanIntervalMs: 350,

    printedWidthMeters: 0.10,
    printedHeightMeters: 0.20,
    tagSizeMeters: 0.08,
    tagCenterOffsetMeters: 0.05,

    verticalFovDegrees: 60,
    mirrorVideo: false,

    confirmationFrames: 2,
    lostTimeoutMs: 2500,

    unityObject: "PatternTrackingSystem",
    unityMethod: "ReceivePatternPose",

    debug: true
  };

  const pageDefinitions = [
    { page: 1, top: 0, bottom: 100 },
    { page: 2, top: 6, bottom: 101 },
    { page: 3, top: 13, bottom: 102 },
    { page: 4, top: 21, bottom: 103 },
    { page: 5, top: 29, bottom: 104 },
    { page: 6, top: 37, bottom: 105 },
    { page: 7, top: 45, bottom: 106 },
    { page: 8, top: 52, bottom: 107 }
  ];

  const state = {
    ready: false,
    scanning: false,
    videoReady: false,
    targetsLoaded: 8,
    scanCount: 0,
    candidateCount: 0,
    detections: [],
    lastScanDurationMs: 0,
    stage: "Not started",
    lastError: "",
    rawTagIDs: [],
    pairedPages: []
  };

  window.ManifestoPatternStatus = state;

  let video = null;
  let canvas = null;
  let context = null;
  let worker = null;
  let workerReady = false;
  let initialized = false;
  let initialization = null;
  let scanning = false;
  let scanBusy = false;
  let scanTimer = null;
  let frameWidth = 0;
  let frameHeight = 0;
  let lastScanTime = 0;

  const tracks = new Map();
  const tagLookup = new Map();

  for (const definition of pageDefinitions) {
    tagLookup.set(definition.top, {
      page: definition.page,
      position: "top"
    });

    tagLookup.set(definition.bottom, {
      page: definition.page,
      position: "bottom"
    });
  }

  function log(...args) {
    if (config.debug)
      console.log("[ManifestoAprilTag]", ...args);
  }

  function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function getVideo() {
    const element = document.getElementById("camera");

    if (!element ||
        element.readyState < 2 ||
        element.videoWidth <= 0 ||
        element.videoHeight <= 0)
      return null;

    return element;
  }

  async function waitForVideo() {
    state.stage = "Waiting for camera";

    for (let i = 0; i < 120; i++) {
      const element = getVideo();

      if (element)
        return element;

      await delay(250);
    }

    throw new Error("Existing camera video is unavailable");
  }

  function getUnity() {
    const unity = window.ARFishingUnity;

    return unity &&
      typeof unity.SendMessage === "function"
      ? unity
      : null;
  }

  function sendPose(data) {
    const unity = getUnity();

    if (!unity)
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

  async function createWorker() {
    state.stage = "Initializing AprilTag worker";

    return new Promise((resolve, reject) => {
      const instance = new Worker(config.workerUrl);
      let settled = false;

      function fail(error) {
        if (settled)
          return;

        settled = true;
        instance.terminate();
        reject(error instanceof Error
          ? error
          : new Error(String(error)));
      }

      const timeout = setTimeout(() => {
        fail(new Error("AprilTag worker initialization timeout"));
      }, 20000);

      instance.onerror = event => {
        state.lastError =
          event.message || "AprilTag worker error";

        if (!settled) {
          clearTimeout(timeout);
          fail(new Error(state.lastError));
        }
      };

      instance.onmessage = event => {
        const message = event.data;

        if (!message)
          return;

        if (message.type === "ready") {
          clearTimeout(timeout);
          settled = true;

          worker = instance;
          workerReady = true;

          instance.onmessage = handleWorkerMessage;
          resolve();
          return;
        }

        if (message.type === "error") {
          clearTimeout(timeout);
          fail(new Error(message.message));
        }
      };
    });
  }

  async function initialize() {
    if (initialized)
      return;

    if (initialization)
      return initialization;

    initialization = (async () => {
      state.lastError = "";

      video = await waitForVideo();
      state.videoReady = true;

      canvas = document.createElement("canvas");
      context = canvas.getContext("2d", {
        willReadFrequently: true
      });

      if (!context)
        throw new Error("Cannot create Canvas 2D context");

      await createWorker();

      initialized = true;
      state.ready = true;
      state.stage = "Ready";

      log("AprilTag 36h11 detector ready.");
    })();

    try {
      await initialization;
    }
    catch (error) {
      state.lastError = String(error);
      state.stage = "Initialization failed";
      throw error;
    }
    finally {
      initialization = null;
    }
  }

  function captureFrame() {
    const scale = Math.min(
      1,
      config.scanWidth / video.videoWidth
    );

    const width = Math.max(
      1,
      Math.round(video.videoWidth * scale)
    );

    const height = Math.max(
      1,
      Math.round(video.videoHeight * scale)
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
      video, 0, 0,
      width, height
    );

    context.restore();

    const image = context.getImageData(
      0, 0,
      width, height
    );

    const rgba = image.data;
    const gray = new Uint8Array(width * height);

    for (let i = 0, j = 0; j < gray.length; i += 4, j++) {
      gray[j] = Math.round(
        rgba[i] * 0.299 +
        rgba[i + 1] * 0.587 +
        rgba[i + 2] * 0.114
      );
    }

    frameWidth = width;
    frameHeight = height;

    return {
      width,
      height,
      pixels: gray
    };
  }

  function sendFrame() {
    if (!scanning ||
        !workerReady ||
        !worker ||
        scanBusy ||
        !getVideo())
      return;

    const now = performance.now();

    if (now - lastScanTime < config.scanIntervalMs)
      return;

    lastScanTime = now;
    scanBusy = true;

    try {
      const frame = captureFrame();

      worker.postMessage({
        type: "frame",
        width: frame.width,
        height: frame.height,
        pixels: frame.pixels.buffer
      }, [frame.pixels.buffer]);
    }
    catch (error) {
      scanBusy = false;
      state.lastError = String(error);
      console.error("[ManifestoAprilTag]", error);
    }
  }

  function dot(a, b) {
    return a[0] * b[0] +
      a[1] * b[1] +
      a[2] * b[2];
  }

  function cross(a, b) {
    return [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0]
    ];
  }

  function normalize(v) {
    const length = Math.sqrt(dot(v, v));

    if (length < 0.00000001)
      return null;

    return v.map(value => value / length);
  }

  function distance(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function tagCenter(tag) {
    const corners = tag.corners;

    return {
      x: corners.reduce((sum, p) => sum + p.x, 0) / 4,
      y: corners.reduce((sum, p) => sum + p.y, 0) / 4
    };
  }

  function averageTagSize(tag) {
    const p = tag.corners;

    return (
      distance(p[0], p[1]) +
      distance(p[1], p[2]) +
      distance(p[2], p[3]) +
      distance(p[3], p[0])
    ) / 4;
  }

  function orientationAxes(top, bottom) {
    if (top && bottom) {
      const a = tagCenter(top);
      const b = tagCenter(bottom);

      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const length = Math.hypot(dx, dy);

      if (length > 5) {
        return {
          right: { x: dy / length, y: -dx / length },
          down: { x: dx / length, y: dy / length }
        };
      }
    }

    return {
      right: { x: 1, y: 0 },
      down: { x: 0, y: 1 }
    };
  }

  function orderTagCorners(tag, axes) {
    const center = tagCenter(tag);

    const decorated = tag.corners.map(p => {
      const dx = p.x - center.x;
      const dy = p.y - center.y;

      return {
        point: p,
        u: dx * axes.right.x + dy * axes.right.y,
        v: dx * axes.down.x + dy * axes.down.y
      };
    });

    function extreme(scoreFunction, ascending) {
      return [...decorated].sort((a, b) => {
        return ascending
          ? scoreFunction(a) - scoreFunction(b)
          : scoreFunction(b) - scoreFunction(a);
      })[0].point;
    }

    const tl = extreme(p => p.u + p.v, true);
    const tr = extreme(p => p.u - p.v, false);
    const br = extreme(p => p.u + p.v, false);
    const bl = extreme(p => p.u - p.v, true);

    if (new Set([tl, tr, br, bl]).size !== 4)
      return null;

    return [tl, tr, br, bl];
  }

  function solveLinearSystem(matrix, vector) {
    const size = vector.length;

    const a = matrix.map(
      (row, i) => [...row, vector[i]]
    );

    for (let i = 0; i < size; i++) {
      let pivot = i;

      for (let r = i + 1; r < size; r++) {
        if (Math.abs(a[r][i]) >
            Math.abs(a[pivot][i]))
          pivot = r;
      }

      if (Math.abs(a[pivot][i]) < 1e-10)
        return null;

      [a[i], a[pivot]] = [a[pivot], a[i]];

      const divisor = a[i][i];

      for (let c = i; c <= size; c++)
        a[i][c] /= divisor;

      for (let r = 0; r < size; r++) {
        if (r === i) continue;

        const factor = a[r][i];

        for (let c = i; c <= size; c++)
          a[r][c] -= factor * a[i][c];
      }
    }

    return a.map(row => row[size]);
  }

  function fitHomography(worldPoints, imagePoints) {
    const rows = [];
    const values = [];

    for (let i = 0; i < worldPoints.length; i++) {
      const X = worldPoints[i][0];
      const Y = worldPoints[i][1];

      const u = imagePoints[i].x;
      const v = imagePoints[i].y;

      rows.push([
        X, Y, 1, 0, 0, 0,
        -u * X, -u * Y
      ]);

      values.push(u);

      rows.push([
        0, 0, 0, X, Y, 1,
        -v * X, -v * Y
      ]);

      values.push(v);
    }

    const count = 8;
    const normalMatrix = Array.from(
      { length: count },
      () => Array(count).fill(0)
    );

    const normalVector = Array(count).fill(0);

    for (let r = 0; r < rows.length; r++) {
      for (let i = 0; i < count; i++) {
        normalVector[i] += rows[r][i] * values[r];

        for (let j = 0; j < count; j++)
          normalMatrix[i][j] += rows[r][i] * rows[r][j];
      }
    }

    const result = solveLinearSystem(
      normalMatrix,
      normalVector
    );

    return result ? [...result, 1] : null;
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

  const length = Math.hypot(qx, qy, qz, qw);

  if (!Number.isFinite(length) || length < 0.000001)
    return null;

  return {
    qx: qx / length,
    qy: qy / length,
    qz: qz / length,
    qw: qw / length
  };
}

  function reconstructPose(pageID, top, bottom) {
    const axes = orientationAxes(top, bottom);
    const world = [];
    const image = [];

    const half = config.tagSizeMeters / 2;
    const offset = config.tagCenterOffsetMeters;

    function appendTag(tag, yCenter) {
      if (!tag)
        return;

      const corners = orderTagCorners(tag, axes);

      if (!corners)
        return;

      const coords = [
        [-half, yCenter + half],
        [half, yCenter + half],
        [half, yCenter - half],
        [-half, yCenter - half]
      ];

      for (let i = 0; i < 4; i++) {
        world.push(coords[i]);
        image.push(corners[i]);
      }
    }

    appendTag(top, offset);
    appendTag(bottom, -offset);

    if (world.length < 4)
      return null;

    const H = fitHomography(world, image);

    if (!H)
      return null;

    const fov = config.verticalFovDegrees *
      Math.PI / 180;

    const fy = frameHeight / (
      2 * Math.tan(fov * 0.5)
    );

    const fx = fy;
    const cx = frameWidth * 0.5;
    const cy = frameHeight * 0.5;

    function getColumn(j) {
      const u = H[j];
      const v = H[3 + j];
      const d = H[6 + j];

      return [
        (u - cx * d) / fx,
        (v - cy * d) / fy,
        d
      ];
    }

    const a = getColumn(0);
    const b = getColumn(1);
    const c = getColumn(2);

    const aLength = Math.sqrt(dot(a, a));
    const bLength = Math.sqrt(dot(b, b));

    if (aLength < 1e-9 || bLength < 1e-9)
      return null;

    const multiplier = 2 / (aLength + bLength);
    const sign = c[2] < 0 ? -1 : 1;

    const r1 = normalize(
      a.map(v => v * multiplier * sign)
    );

    const rawR2 =
      b.map(v => v * multiplier * sign);

    if (!r1)
      return null;

    const projection = dot(r1, rawR2);

    const r2 = normalize(
      rawR2.map(
        (value, i) => value - projection * r1[i]
      )
    );

    if (!r2)
      return null;

    const translation =
      c.map(v => v * multiplier * sign);

    if (!Number.isFinite(translation[2]) ||
        translation[2] < 0.05 ||
        translation[2] > 5)
      return null;

    const unityX = [r1[0], -r1[1], r1[2]];
    const unityY = [r2[0], -r2[1], r2[2]];
    const unityZ = normalize(
      cross(unityX, unityY)
    );

    if (!unityZ)
      return null;

    const rotation = quaternionFromAxes(
      unityX,
      unityY,
      unityZ
    );

    if (!rotation)
      return null;

    return {
      patternID: pageID,
      visible: true,
      x: translation[0],
      y: -translation[1],
      z: translation[2],
      ...rotation,
      score: 1
    };
  }

  function groupTags(tags) {
    const found = new Map();

    for (const definition of pageDefinitions) {
      found.set(definition.page, {
        page: definition.page,
        top: null,
        bottom: null
      });
    }

    for (const tag of tags) {
      const mapping = tagLookup.get(tag.id);

      if (!mapping)
        continue;

      const page = found.get(mapping.page);

      if (!page)
        continue;

      const existing = page[mapping.position];

      if (!existing ||
          averageTagSize(tag) > averageTagSize(existing))
        page[mapping.position] = tag;
    }

    return [...found.values()].filter(
      page => page.top || page.bottom
    );
  }

  function getTrack(page) {
    if (!tracks.has(page)) {
      tracks.set(page, {
        hits: 0,
        confirmed: false,
        lastSeen: -10000,
        pose: null
      });
    }

    return tracks.get(page);
  }

  function publishTags(tags) {
    const now = performance.now();
    const groups = groupTags(tags);
    const detected = new Set();
    const paired = [];

    for (const group of groups) {
      const pose = reconstructPose(
        group.page,
        group.top,
        group.bottom
      );

      if (!pose)
        continue;

      detected.add(group.page);

      if (group.top && group.bottom)
        paired.push(group.page);

      const track = getTrack(group.page);

      if (now - track.lastSeen > config.lostTimeoutMs)
        track.hits = 0;

      track.hits++;
      track.lastSeen = now;
      track.pose = pose;

      if (track.hits >= config.confirmationFrames)
        track.confirmed = true;

      if (track.confirmed)
        sendPose(pose);
    }

    for (const [page, track] of tracks) {
      if (detected.has(page))
        continue;

      if (now - track.lastSeen <
          config.lostTimeoutMs)
        continue;

      if (track.confirmed) {
        sendPose({
          patternID: page,
          visible: false
        });
      }

      tracks.delete(page);
    }

    state.detections = [...tracks.entries()]
      .filter(([, track]) =>
        track.confirmed &&
        now - track.lastSeen < config.lostTimeoutMs
      )
      .map(([page]) => page)
      .sort((a, b) => a - b);

    state.pairedPages = paired;
  }

  function handleWorkerMessage(event) {
    const message = event.data;

    if (!message)
      return;

    if (message.type === "error") {
      scanBusy = false;
      state.lastError = message.message;
      state.stage = "Detector error";
      console.error("[ManifestoAprilTag]", message.message);
      return;
    }

    if (message.type !== "detections")
      return;

    scanBusy = false;

    state.scanCount++;
    state.lastScanDurationMs = message.processingMs;
    state.candidateCount = message.tags.length;
    state.rawTagIDs = message.tags.map(tag => tag.id);

    if (scanning) {
      frameWidth = message.width;
      frameHeight = message.height;

      publishTags(message.tags);
      state.stage = "Scanning";
      state.lastError = "";
    }
  }

  async function start() {
    await initialize();

    if (scanning)
      return;

    scanning = true;
    state.scanning = true;
    state.stage = "Scanning";

    lastScanTime = 0;
    scanBusy = false;

    scanTimer = setInterval(
      sendFrame,
      100
    );

    log("AprilTag scanning started.");
  }

  function stop() {
    scanning = false;
    state.scanning = false;

    if (scanTimer !== null)
      clearInterval(scanTimer);

    scanTimer = null;
    state.stage = initialized ? "Paused" : "Not started";

    for (const [page, track] of tracks) {
      if (!track.confirmed)
        continue;

      sendPose({
        patternID: page,
        visible: false
      });
    }

    tracks.clear();
    state.detections = [];
    state.rawTagIDs = [];
    state.pairedPages = [];
  }

  async function restart() {
    stop();
    await delay(100);
    await start();
  }

  function testPage(pageID) {
    if (!Number.isInteger(pageID) ||
        pageID < 1 ||
        pageID > 8)
      return;

    sendPose({
      patternID: pageID,
      visible: true,
      x: 0,
      y: 0,
      z: 0.75,
      qx: 0,
      qy: 0,
      qz: 0,
      qw: 1,
      score: 1
    });
  }

  window.ManifestoPatternTracker = {
    config,
    state,
    pageDefinitions,
    start,
    stop,
    restart,
    testPage
  };

  state.stage = "Script loaded";
})();

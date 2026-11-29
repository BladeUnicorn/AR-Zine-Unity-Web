
const video = document.getElementById("camera");
const startButton = document.getElementById("start");
const switchButton = document.getElementById("switch");
const debugButton = document.getElementById("debugButton");
const status = document.getElementById("status");
const debugCanvas = document.getElementById("debug");
const debugCtx = debugCanvas.getContext("2d");

let handLandmarker = null;
let stream = null;
let running = false;
let busy = false;
let debugVisible = false;
let facingMode = "environment";
let trackingGeneration = 0;

let lastDetection = 0;
let lastVideoTime = -1;
let cameraDescription = "";

const detectionInterval = 50;
const forwardDepthInfluence = 0.65;
const preferredBackZoom = 0.5;
const preferUltraWide = true;

function vec(x, y, z) {
  return { x, y, z };
}

function add(a, b) {
  return vec(a.x + b.x, a.y + b.y, a.z + b.z);
}

function sub(a, b) {
  return vec(a.x - b.x, a.y - b.y, a.z - b.z);
}

function mul(v, s) {
  return vec(v.x * s, v.y * s, v.z * s);
}

function dot(a, b) {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function cross(a, b) {
  return vec(
    a.y * b.z - a.z * b.y,
    a.z * b.x - a.x * b.z,
    a.x * b.y - a.y * b.x
  );
}

function length(v) {
  return Math.hypot(v.x, v.y, v.z);
}

function normalize(v) {
  const len = length(v);
  if (len < 0.000001) return vec(0, 0, 0);
  return mul(v, 1 / len);
}

function distance(a, b) {
  return length(sub(a, b));
}

function getHandedness(result) {
  const categories =
    result.handedness?.[0] ??
    result.handednesses?.[0] ??
    [];

  return categories[0]?.categoryName ?? "Unknown";
}

function toDisplayPoint(point) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const screenW = video.clientWidth;
  const screenH = video.clientHeight;

  if (!vw || !vh || !screenW || !screenH)
    return { x: 0.5, y: 0.5 };

  const scale = Math.max(screenW / vw, screenH / vh);
  const renderedW = vw * scale;
  const renderedH = vh * scale;
  const cropX = (renderedW - screenW) * 0.5;
  const cropY = (renderedH - screenH) * 0.5;

  const px = facingMode === "user" ? 1 - point.x : point.x;

  return {
    x: (px * renderedW - cropX) / screenW,
    y: (point.y * renderedH - cropY) / screenH
  };
}

function getPalmCenter(lm) {
  const indices = [0, 5, 9, 13, 17];
  const weights = [0.30, 0.15, 0.25, 0.15, 0.15];

  let x = 0;
  let y = 0;

  for (let i = 0; i < indices.length; i++) {
    x += lm[indices[i]].x * weights[i];
    y += lm[indices[i]].y * weights[i];
  }

  return { x, y };
}

function getFingerDirection2D(lm) {
  const wrist = toDisplayPoint(lm[0]);

  const middle = toDisplayPoint({
    x: lm[9].x * 0.65 + lm[10].x * 0.35,
    y: lm[9].y * 0.65 + lm[10].y * 0.35
  });

  const dx = (middle.x - wrist.x) * window.innerWidth;
  const dy = (wrist.y - middle.y) * window.innerHeight;
  const magnitude = Math.hypot(dx, dy);

  if (magnitude < 1) return null;

  return {
    x: dx / magnitude,
    y: dy / magnitude,
    magnitude
  };
}

function computePalmPose(lm, world, handedness) {
  const direction2D = getFingerDirection2D(lm);
  if (!direction2D) return null;

  let depthRatio = 0;
  let dorsal = vec(0, 0, -1);

  if (world && world.length >= 21) {
    const wrist = world[0];
    const middle = add(
      mul(world[9], 0.65),
      mul(world[10], 0.35)
    );

    const finger3D = sub(middle, wrist);
    const fingerLength3D = Math.max(0.0001, length(finger3D));

    depthRatio = Math.max(
      -2,
      Math.min(2, -finger3D.z / fingerLength3D)
    );

    const cameraPoint = p => vec(
      facingMode === "user" ? -p.x : p.x,
      -p.y,
      -p.z
    );

    const wrist3D = cameraPoint(world[0]);
    const index3D = cameraPoint(world[5]);
    const pinky3D = cameraPoint(world[17]);

    const across = normalize(sub(index3D, pinky3D));
    const approximateForward = normalize(
      sub(cameraPoint(middle), wrist3D)
    );

    let normal = normalize(cross(approximateForward, across));

    if (handedness === "Right")
      normal = mul(normal, -1);

    if (length(normal) > 0.001)
      dorsal = normal;
  }

  const depth = depthRatio * forwardDepthInfluence;

  const forward = normalize(vec(
    direction2D.x,
    direction2D.y,
    depth
  ));

  dorsal = sub(dorsal, mul(forward, dot(dorsal, forward)));

  if (length(dorsal) < 0.001) {
    const fallback = vec(0, 0, -1);
    dorsal = sub(fallback, mul(forward, dot(fallback, forward)));
  }

  if (length(dorsal) < 0.001) {
    const fallback = vec(0, 1, 0);
    dorsal = sub(fallback, mul(forward, dot(fallback, forward)));
  }

  return {
    forward,
    dorsal: normalize(dorsal)
  };
}

function classifyGesture(points) {
  const wrist = points[0];
  const tips = [8, 12, 16, 20];
  const bases = [5, 9, 13, 17];

  let extended = 0;
  let folded = 0;

  for (let i = 0; i < 4; i++) {
    const tipDistance = distance(points[tips[i]], wrist);
    const baseDistance = distance(points[bases[i]], wrist);

    if (tipDistance > baseDistance * 1.35) extended++;
    if (tipDistance < baseDistance * 1.12) folded++;
  }

  return {
    open: extended >= 4,
    fist: folded >= 4
  };
}

function emptyPacket() {
  return {
    valid: false,
    sx: 0,
    sy: 0,
    fx: 0,
    fy: 0,
    fz: 1,
    ux: 0,
    uy: 1,
    uz: 0,
    size: 0,
    handedness: "Unknown",
    open: false,
    fist: false
  };
}

function buildPacket(result) {
  if (!result.landmarks?.length)
    return emptyPacket();

  const lm = result.landmarks[0];
  const world = result.worldLandmarks?.[0] ?? null;
  const handedness = getHandedness(result);
  const display = toDisplayPoint(getPalmCenter(lm));
  const gesture = classifyGesture(lm);
  const pose = computePalmPose(lm, world, handedness);

  if (!pose) return emptyPacket();

  return {
    valid: true,
    sx: display.x,
    sy: display.y,
    fx: pose.forward.x,
    fy: pose.forward.y,
    fz: pose.forward.z,
    ux: pose.dorsal.x,
    uy: pose.dorsal.y,
    uz: pose.dorsal.z,
    size: distance(lm[5], lm[17]),
    handedness,
    open: gesture.open,
    fist: gesture.fist
  };
}

function sendPacket(packet) {
  if (!window.ARFishingUnity) return;

  window.ARFishingUnity.SendMessage(
    "WebARBridge",
    "ReceiveHandData",
    JSON.stringify(packet)
  );
}

function drawDebug(points) {
  const width = debugCanvas.width;
  const height = debugCanvas.height;

  debugCtx.clearRect(0, 0, width, height);

  if (!debugVisible || !points) return;

  const connections = [
    [0, 1], [1, 2], [2, 3], [3, 4],
    [0, 5], [5, 6], [6, 7], [7, 8],
    [5, 9], [9, 10], [10, 11], [11, 12],
    [9, 13], [13, 14], [14, 15], [15, 16],
    [13, 17], [17, 18], [18, 19], [19, 20],
    [0, 17]
  ];

  debugCtx.strokeStyle = "rgba(0,255,170,0.65)";
  debugCtx.lineWidth = 1.5;

  for (const [a, b] of connections) {
    const p1 = toDisplayPoint(points[a]);
    const p2 = toDisplayPoint(points[b]);

    debugCtx.beginPath();
    debugCtx.moveTo(p1.x * width, p1.y * height);
    debugCtx.lineTo(p2.x * width, p2.y * height);
    debugCtx.stroke();
  }

  debugCtx.fillStyle = "#00ffaa";

  for (const point of points) {
    const p = toDisplayPoint(point);

    debugCtx.beginPath();
    debugCtx.arc(p.x * width, p.y * height, 3, 0, Math.PI * 2);
    debugCtx.fill();
  }

  const center = toDisplayPoint(getPalmCenter(points));
  const cx = center.x * width;
  const cy = center.y * height;

  debugCtx.fillStyle = "#ffb627";
  debugCtx.beginPath();
  debugCtx.arc(cx, cy, 5, 0, Math.PI * 2);
  debugCtx.fill();

  const direction = getFingerDirection2D(points);

  if (!direction) return;

  const endX = cx + direction.x * 100;
  const endY = cy - direction.y * 100;

  debugCtx.strokeStyle = "#ffcc00";
  debugCtx.lineWidth = 4;

  debugCtx.beginPath();
  debugCtx.moveTo(cx, cy);
  debugCtx.lineTo(endX, endY);
  debugCtx.stroke();

  const angle = Math.atan2(endY - cy, endX - cx);

  debugCtx.beginPath();
  debugCtx.moveTo(endX, endY);
  debugCtx.lineTo(
    endX - 12 * Math.cos(angle - 0.55),
    endY - 12 * Math.sin(angle - 0.55)
  );
  debugCtx.moveTo(endX, endY);
  debugCtx.lineTo(
    endX - 12 * Math.cos(angle + 0.55),
    endY - 12 * Math.sin(angle + 0.55)
  );
  debugCtx.stroke();
}

function isUltraWideLabel(label) {
  return /ultra[\s_-]?wide|ultrawide|0[.,]5\s*[x×]|超广角|超廣角/i.test(label);
}

function isFrontLabel(label) {
  return /front|user|facetime|selfie|前置|前鏡頭/i.test(label);
}

function isBackLabel(label) {
  return /back|rear|environment|后置|後置|背面/i.test(label);
}

async function listCameraDevices() {
  const all = await navigator.mediaDevices.enumerateDevices();
  const cameras = all.filter(device => device.kind === "videoinput");

  console.table(cameras.map(device => ({
    label: device.label,
    deviceId: device.deviceId
  })));

  return cameras;
}

async function requestCamera(constraints) {
  return navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30 },
      ...constraints
    }
  });
}

function stopCameraStream() {
  if (stream) {
    stream.getTracks().forEach(track => track.stop());
    stream = null;
  }

  video.pause();
  video.srcObject = null;
}

async function tryUltraWideCamera(initialStream) {
  if (facingMode !== "environment" || !preferUltraWide)
    return initialStream;

  let devices;

  try {
    devices = await listCameraDevices();
  }
  catch (error) {
    console.warn("[AR Camera] Cannot enumerate devices:", error);
    return initialStream;
  }

  const candidates = devices.filter(device => {
    const label = device.label || "";

    return isUltraWideLabel(label) &&
      !isFrontLabel(label) &&
      (isBackLabel(label) || !/front|user/i.test(label));
  });

  if (!candidates.length) {
    console.log(
      "[AR Camera] Ultra Wide camera not exposed. Checking zoom support."
    );

    return initialStream;
  }

  const selected = candidates[0];

  console.log(
    "[AR Camera] Trying physical Ultra Wide camera:",
    selected.label
  );

  initialStream.getTracks().forEach(track => track.stop());

  try {
    return await requestCamera({
      deviceId: { exact: selected.deviceId }
    });
  }
  catch (error) {
    console.warn(
      "[AR Camera] Ultra Wide selection failed:",
      error
    );

    return requestCamera({
      facingMode: { ideal: "environment" }
    });
  }
}

async function trySetHalfZoom(track) {
  if (!track || facingMode !== "environment")
    return false;

  if (typeof track.getCapabilities !== "function")
    return false;

  const capabilities = track.getCapabilities();
  const zoom = capabilities.zoom;

  console.log("[AR Camera] Capabilities:", capabilities);

  if (!zoom || typeof zoom.min !== "number")
    return false;

  if (preferredBackZoom < zoom.min ||
      preferredBackZoom > zoom.max) {
    console.log(
      "[AR Camera] 0.5x not supported. Zoom range:",
      zoom.min, zoom.max
    );

    return false;
  }

  try {
    await track.applyConstraints({
      advanced: [{ zoom: preferredBackZoom }]
    });

    const settings = track.getSettings();

    console.log(
      "[AR Camera] Zoom requested:",
      preferredBackZoom,
      "Actual setting:",
      settings.zoom
    );

    return Math.abs(
      (settings.zoom ?? -1) - preferredBackZoom
    ) < 0.05;
  }
  catch (error) {
    console.warn("[AR Camera] Zoom adjustment failed:", error);
    return false;
  }
}

async function startCamera() {
  stopCameraStream();

  const requestedFacing = facingMode;

  let selectedStream = await requestCamera({
    facingMode: { ideal: requestedFacing }
  });

  if (requestedFacing === "environment")
    selectedStream = await tryUltraWideCamera(selectedStream);

  stream = selectedStream;

  const track = stream.getVideoTracks()[0];
  const label = track?.label || "Camera";

  let halfZoomApplied = false;

  if (requestedFacing === "environment")
    halfZoomApplied = await trySetHalfZoom(track);

  video.srcObject = stream;
  await video.play();

  video.style.transform =
    requestedFacing === "user" ? "scaleX(-1)" : "none";

  const settings = track?.getSettings?.() ?? {};

  const selectedUltraWide = isUltraWideLabel(label);

  if (requestedFacing === "user") {
    cameraDescription = "Front";
  }
  else if (selectedUltraWide) {
    cameraDescription = "Ultra Wide (device)";
  }
  else if (halfZoomApplied) {
    cameraDescription = "0.5x zoom setting";
  }
  else {
    cameraDescription = "Back (0.5x unavailable)";
  }

  console.log("[AR Camera] Active:", {
    label,
    mode: cameraDescription,
    width: video.videoWidth,
    height: video.videoHeight,
    settings
  });

  status.textContent = "Camera: " + cameraDescription;

  switchButton.disabled = false;
}

async function loadMediaPipe() {
  status.textContent = "Loading hand tracking library...";

  const vision = await import("./vendor/vision_bundle.mjs");

  const fileset = await vision.FilesetResolver.forVisionTasks(
    "./vendor/wasm"
  );

  const options = {
    baseOptions: {
      modelAssetPath: "./models/hand_landmarker.task",
      delegate: "GPU"
    },
    runningMode: "VIDEO",
    numHands: 1,
    minHandDetectionConfidence: 0.55,
    minHandPresenceConfidence: 0.55,
    minTrackingConfidence: 0.55
  };

  try {
    handLandmarker = await vision.HandLandmarker.createFromOptions(
      fileset, options
    );
  }
  catch (error) {
    options.baseOptions.delegate = "CPU";

    handLandmarker = await vision.HandLandmarker.createFromOptions(
      fileset, options
    );
  }
}

async function startTracking() {
  if (busy) return;

  busy = true;
  startButton.disabled = true;
  running = false;
  trackingGeneration++;

  try {
    if (!handLandmarker)
      await loadMediaPipe();

    await startCamera();

    running = true;
    lastDetection = 0;
    lastVideoTime = -1;

    const generation = trackingGeneration;
    requestAnimationFrame(t => updateTracking(t, generation));
  }
  catch (error) {
    running = false;
    startButton.disabled = false;
    status.textContent = "Start failed: " + error.message;
    console.error(error);
  }
  finally {
    busy = false;
  }
}

function updateTracking(timestamp, generation) {
  if (!running || generation !== trackingGeneration)
    return;

  requestAnimationFrame(t => updateTracking(t, generation));

  if (!handLandmarker || video.readyState < 2)
    return;

  if (timestamp - lastDetection < detectionInterval)
    return;

  if (video.currentTime === lastVideoTime)
    return;

  lastDetection = timestamp;
  lastVideoTime = video.currentTime;

  try {
    const result = handLandmarker.detectForVideo(
      video, timestamp
    );

    const packet = buildPacket(result);
    sendPacket(packet);

    if (debugCanvas.width !== window.innerWidth ||
        debugCanvas.height !== window.innerHeight) {
      debugCanvas.width = window.innerWidth;
      debugCanvas.height = window.innerHeight;
    }

    drawDebug(result.landmarks?.[0]);

    if (packet.valid) {
      status.textContent =
        "Camera: " + cameraDescription +
        " | Hand: " + packet.handedness + " · " +
        (packet.open ? "Open" :
         packet.fist ? "Fist" : "Moving");
    }
    else {
      status.textContent =
        "Camera: " + cameraDescription +
        " | Looking for one hand...";
    }
  }
  catch (error) {
    console.error("Tracking error:", error);
    status.textContent = "Tracking error: " + error.message;
  }
}

startButton.addEventListener("click", startTracking);

switchButton.addEventListener("click", async () => {
  if (busy) return;

  busy = true;
  running = false;
  trackingGeneration++;
  switchButton.disabled = true;

  const previousFacing = facingMode;

  facingMode = facingMode === "environment"
    ? "user"
    : "environment";

  try {
    await startCamera();

    running = true;
    lastDetection = 0;
    lastVideoTime = -1;

    const generation = trackingGeneration;
    requestAnimationFrame(t => updateTracking(t, generation));
  }
  catch (error) {
    console.error("Camera switch failed:", error);
    status.textContent = "Camera switch failed: " + error.message;
    facingMode = previousFacing;
  }
  finally {
    busy = false;
    switchButton.disabled = !stream;
  }
});

debugButton.addEventListener("click", () => {
  debugVisible = !debugVisible;

  debugButton.textContent = debugVisible
    ? "Hide Hand Points"
    : "Show Hand Points";

  if (!debugVisible)
    debugCtx.clearRect(0, 0, debugCanvas.width, debugCanvas.height);
});

window.addEventListener("pagehide", () => {
  running = false;
  trackingGeneration++;
  stopCameraStream();
});

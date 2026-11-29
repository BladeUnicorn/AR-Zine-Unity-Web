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

const detectionInterval = 50;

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

  if (len < 0.000001)
    return vec(0, 0, 0);

  return mul(v, 1 / len);
}

function distance(a, b) {
  return length(sub(a, b));
}

function toCameraVector(point) {
  const mirrored = facingMode === "user";

  return vec(
    mirrored ? -point.x : point.x,
    -point.y,
    point.z
  );
}

function getHandedness(result) {
  const categories =
    result.handedness?.[0] ??
    result.handednesses?.[0] ??
    [];

  return categories[0]?.categoryName ?? "Unknown";
}

function computePalmAxes(world, handedness) {
  const points = world.map(toCameraVector);

  const wrist = points[0];
  const indexMCP = points[5];
  const middleMCP = points[9];
  const middlePIP = points[10];
  const pinkyMCP = points[17];

  let forward = normalize(
    sub(
      add(mul(middleMCP, 0.35), mul(middlePIP, 0.65)),
      wrist
    )
  );

  let across = normalize(sub(indexMCP, pinkyMCP));

  if (length(forward) < 0.001)
    forward = vec(0, 1, 0);

  if (length(across) < 0.001)
    across = vec(1, 0, 0);

  across = normalize(
    sub(across, mul(forward, dot(across, forward)))
  );

  if (length(across) < 0.001)
    across = vec(1, 0, 0);

  const backNormalRight = cross(forward, across);

  let dorsal = normalize(
    handedness === "Left"
      ? mul(backNormalRight, -1)
      : backNormalRight
  );

  if (length(dorsal) < 0.001)
    dorsal = vec(0, 0, -1);

  dorsal = normalize(
    sub(dorsal, mul(forward, dot(dorsal, forward)))
  );

  const right = normalize(cross(dorsal, forward));
  dorsal = normalize(cross(forward, right));

  return { forward, dorsal };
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

    if (tipDistance > baseDistance * 1.35)
      extended++;

    if (tipDistance < baseDistance * 1.12)
      folded++;
  }

  return {
    open: extended >= 4,
    fist: folded >= 4
  };
}

function getPalmCenter(lm) {
  const wrist = lm[0];
  const index = lm[5];
  const middle = lm[9];
  const ring = lm[13];
  const pinky = lm[17];

  return {
    x:
      wrist.x * 0.30 +
      index.x * 0.15 +
      middle.x * 0.25 +
      ring.x * 0.15 +
      pinky.x * 0.15,

    y:
      wrist.y * 0.30 +
      index.y * 0.15 +
      middle.y * 0.25 +
      ring.y * 0.15 +
      pinky.y * 0.15
  };
}

function toDisplayPoint(point) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;

  if (!vw || !vh)
    return { x: 0.5, y: 0.5 };

  const screenW = video.clientWidth;
  const screenH = video.clientHeight;

  if (!screenW || !screenH)
    return { x: 0.5, y: 0.5 };

  const scale = Math.max(screenW / vw, screenH / vh);

  const renderedW = vw * scale;
  const renderedH = vh * scale;

  const cropX = (renderedW - screenW) * 0.5;
  const cropY = (renderedH - screenH) * 0.5;

  let px = point.x;

  if (facingMode === "user")
    px = 1 - px;

  return {
    x: (px * renderedW - cropX) / screenW,
    y: (point.y * renderedH - cropY) / screenH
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
  if (!result.landmarks || result.landmarks.length === 0)
    return emptyPacket();

  const lm = result.landmarks[0];
  const palm = getPalmCenter(lm);
  const display = toDisplayPoint(palm);
  const gesture = classifyGesture(lm);
  const handedness = getHandedness(result);

  let forward = vec(0, 1, 0);
  let dorsal = vec(0, 0, -1);

  if (result.worldLandmarks?.length) {
    const axes = computePalmAxes(
      result.worldLandmarks[0],
      handedness
    );

    forward = axes.forward;
    dorsal = axes.dorsal;
  }

  return {
    valid: true,
    sx: display.x,
    sy: display.y,

    fx: forward.x,
    fy: forward.y,
    fz: forward.z,

    ux: dorsal.x,
    uy: dorsal.y,
    uz: dorsal.z,

    size: distance(lm[5], lm[17]),
    handedness,
    open: gesture.open,
    fist: gesture.fist
  };
}

function sendPacket(packet) {
  if (!window.ARFishingUnity)
    return;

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

  if (!debugVisible || !points)
    return;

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
    debugCtx.arc(
      p.x * width,
      p.y * height,
      3,
      0,
      Math.PI * 2
    );
    debugCtx.fill();
  }

  const center = getPalmCenter(points);
  const cp = toDisplayPoint(center);

  debugCtx.fillStyle = "#ffb627";
  debugCtx.beginPath();
  debugCtx.arc(
    cp.x * width,
    cp.y * height,
    6,
    0,
    Math.PI * 2
  );
  debugCtx.fill();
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

async function startCamera() {
  if (stream) {
    stream.getTracks().forEach(track => track.stop());
    stream = null;
  }

  stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      facingMode: { ideal: facingMode },
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30 }
    }
  });

  video.srcObject = stream;
  await video.play();

  video.style.transform =
    facingMode === "user" ? "scaleX(-1)" : "none";

  switchButton.disabled = false;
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

    status.textContent = "Camera ready. Show one hand.";

    const generation = trackingGeneration;
    requestAnimationFrame(t => updateTracking(t, generation));
  }
  catch (error) {
    status.textContent = "Start failed: " + error.message;
    console.error(error);
    running = false;
    startButton.disabled = false;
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
        "Hand: " + packet.handedness + " · " +
        (packet.open ? "Open" :
         packet.fist ? "Fist" : "Moving");
    }
    else {
      status.textContent = "Looking for one hand...";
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
    status.textContent = "Camera switch failed: " + error.message;
    console.error(error);
  }
  finally {
    busy = false;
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

  if (stream) {
    stream.getTracks().forEach(track => track.stop());
    stream = null;
  }
});

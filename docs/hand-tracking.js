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
const forwardDepthInfluence = 0.65;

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

  const middlePoint = {
    x: lm[9].x * 0.65 + lm[10].x * 0.35,
    y: lm[9].y * 0.65 + lm[10].y * 0.35
  };

  const middle = toDisplayPoint(middlePoint);

  const dx = (middle.x - wrist.x) * window.innerWidth;
  const dy = (wrist.y - middle.y) * window.innerHeight;

  const magnitude = Math.hypot(dx, dy);

  if (magnitude < 1)
    return null;

  return {
    x: dx / magnitude,
    y: dy / magnitude,
    magnitude
  };
}

function computePalmPose(lm, world, handedness) {
  const direction2D = getFingerDirection2D(lm);

  if (!direction2D)
    return null;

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

  const screenMagnitude = Math.hypot(
    direction2D.x,
    direction2D.y
  );

  const depth = depthRatio * forwardDepthInfluence;

  const forward = normalize(vec(
    direction2D.x * screenMagnitude,
    direction2D.y * screenMagnitude,
    depth
  ));

  dorsal = sub(dorsal, mul(forward, dot(dorsal, forward)));

  if (length(dorsal) < 0.001) {
    dorsal = sub(
      vec(0, 0, -1),
      mul(forward, dot(vec(0, 0, -1), forward))
    );
  }

  if (length(dorsal) < 0.001) {
    dorsal = sub(
      vec(0, 1, 0),
      mul(forward, dot(vec(0, 1, 0), forward))
    );
  }

  dorsal = normalize(dorsal);

  return {
    forward,
    dorsal,
    screenForward: direction2D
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
  const palm = getPalmCenter(lm);
  const display = toDisplayPoint(palm);
  const gesture = classifyGesture(lm);

  const pose = computePalmPose(lm, world, handedness);

  if (!pose)
    return emptyPacket();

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
  if (!window.ARFishingUnity)
    return;

  window.ARFishingUnity.SendMessage(
    "WebARBridge",
    "ReceiveHandData",
    JSON.stringify(packet)
  );
}

function drawDebug(points, packet) {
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

  const cx = cp.x * width;
  const cy = cp.y * height;

  debugCtx.fillStyle = "#ffb627";
  debugCtx.beginPath();
  debugCtx.arc(cx, cy, 5, 0, Math.PI * 2);
  debugCtx.fill();

  const screenDirection = getFingerDirection2D(points);

  if (screenDirection) {
    const arrowLength = 100;

    const endX = cx + screenDirection.x * arrowLength;
    const endY = cy - screenDirection.y * arrowLength;

    debugCtx.strokeStyle = "#ffcc00";
    debugCtx.lineWidth = 4;
    debugCtx.beginPath();
    debugCtx.moveTo(cx, cy);
    debugCtx.lineTo(endX, endY);
    debugCtx.stroke();

    const angle = Math.atan2(
      endY - cy,
      endX - cx
    );

    const arrowSize = 12;

    debugCtx.beginPath();
    debugCtx.moveTo(endX, endY);
    debugCtx.lineTo(
      endX - arrowSize * Math.cos(angle - 0.55),
      endY - arrowSize * Math.sin(angle - 0.55)
    );
    debugCtx.moveTo(endX, endY);
    debugCtx.lineTo(
      endX - arrowSize * Math.cos(angle + 0.55),
      endY - arrowSize * Math.sin(angle + 0.55)
    );
    debugCtx.stroke();
  }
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
      fileset,
      options
    );
  }
  catch (error) {
    options.baseOptions.delegate = "CPU";

    handLandmarker = await vision.HandLandmarker.createFromOptions(
      fileset,
      options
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
  if (busy)
    return;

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
      video,
      timestamp
    );

    const packet = buildPacket(result);
    sendPacket(packet);

    if (debugCanvas.width !== window.innerWidth ||
        debugCanvas.height !== window.innerHeight) {
      debugCanvas.width = window.innerWidth;
      debugCanvas.height = window.innerHeight;
    }

    drawDebug(result.landmarks?.[0], packet);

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
  if (busy)
    return;

  busy = true;
  running = false;
  trackingGeneration++;

  facingMode =
    facingMode === "environment" ? "user" : "environment";

  try {
    await startCamera();

    running = true;
    lastDetection = 0;
    lastVideoTime = -1;

    const generation = trackingGeneration;
    requestAnimationFrame(t => updateTracking(t, generation));
  }
  catch (error) {
    status.textContent =
      "Camera switch failed: " + error.message;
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
    debugCtx.clearRect(
      0,
      0,
      debugCanvas.width,
      debugCanvas.height
    );
});

window.addEventListener("pagehide", () => {
  running = false;
  trackingGeneration++;

  if (stream) {
    stream.getTracks().forEach(track => track.stop());
    stream = null;
  }
});

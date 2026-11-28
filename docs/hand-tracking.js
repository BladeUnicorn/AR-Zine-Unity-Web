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

let lastDetection = 0;
let lastVideoTime = -1;

const detectionInterval = 50;

function vector(x, y, z) {
  return { x, y, z };
}

function subtract(a, b) {
  return vector(a.x - b.x, a.y - b.y, a.z - b.z);
}

function length(v) {
  return Math.hypot(v.x, v.y, v.z);
}

function normalize(v) {
  const len = length(v);
  if (len < 0.00001) return vector(0, 0, 0);
  return vector(v.x / len, v.y / len, v.z / len);
}

function dot(a, b) {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function makeCameraAxes(world) {
  const p = world.map(point => vector(point.x, -point.y, -point.z));

  const axisX = normalize(subtract(p[5], p[17]));
  const rawY = normalize(subtract(p[9], p[0]));

  const projection = dot(rawY, axisX);

  const axisY = normalize(vector(
    rawY.x - axisX.x * projection,
    rawY.y - axisX.y * projection,
    rawY.z - axisX.z * projection
  ));

  return { axisX, axisY };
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

function toDisplayPoint(point) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;

  if (!vw || !vh) return { x: 0.5, y: 0.5 };

  const screenW = video.clientWidth;
  const screenH = video.clientHeight;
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

function sendPacket(packet) {
  if (!window.ARFishingUnity) return;

  window.ARFishingUnity.SendMessage(
    "WebARBridge",
    "ReceiveHandData",
    JSON.stringify(packet)
  );
}

function emptyPacket() {
  return {
    valid: false,
    sx: 0,
    sy: 0,
    ax: 1,
    ay: 0,
    az: 0,
    bx: 0,
    by: 1,
    bz: 0,
    size: 0,
    open: false,
    fist: false
  };
}

function buildPacket(result) {
  if (!result.landmarks || result.landmarks.length === 0)
    return emptyPacket();

  const lm = result.landmarks[0];

  const palm = {
    x: (lm[0].x + lm[5].x + lm[9].x + lm[17].x) / 4,
    y: (lm[0].y + lm[5].y + lm[9].y + lm[17].y) / 4
  };

  const display = toDisplayPoint(palm);
  const gesture = classifyGesture(lm);

  let axisX = vector(1, 0, 0);
  let axisY = vector(0, 1, 0);

  if (result.worldLandmarks && result.worldLandmarks.length) {
    const axes = makeCameraAxes(result.worldLandmarks[0]);
    axisX = axes.axisX;
    axisY = axes.axisY;
  }

  if (facingMode === "user") {
    axisX.x *= -1;
    axisY.x *= -1;
  }

  return {
    valid: true,
    sx: display.x,
    sy: display.y,
    ax: axisX.x,
    ay: axisX.y,
    az: axisX.z,
    bx: axisY.x,
    by: axisY.y,
    bz: axisY.z,
    size: distance(lm[5], lm[17]),
    open: gesture.open,
    fist: gesture.fist
  };
}

function drawDebug(points) {
  debugCtx.clearRect(0, 0, debugCanvas.width, debugCanvas.height);

  if (!debugVisible || !points) return;

  debugCtx.fillStyle = "#00ffaa";

  for (const point of points) {
    const p = toDisplayPoint(point);

    debugCtx.beginPath();
    debugCtx.arc(
      p.x * debugCanvas.width,
      p.y * debugCanvas.height,
      3,
      0,
      Math.PI * 2
    );

    debugCtx.fill();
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
      fileset, options);
  }
  catch (error) {
    options.baseOptions.delegate = "CPU";

    handLandmarker = await vision.HandLandmarker.createFromOptions(
      fileset, options);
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

  try {
    if (!handLandmarker)
      await loadMediaPipe();

    await startCamera();

    running = true;
    lastDetection = 0;
    lastVideoTime = -1;

    status.textContent = "Camera ready. Show one hand.";
    requestAnimationFrame(updateTracking);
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

function updateTracking(timestamp) {
  if (!running) return;

  requestAnimationFrame(updateTracking);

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
      video, timestamp);

    const packet = buildPacket(result);
    sendPacket(packet);

    debugCanvas.width = video.clientWidth;
    debugCanvas.height = video.clientHeight;

    const hand = result.landmarks?.[0];

    drawDebug(hand);

    if (packet.valid)
      status.textContent = "Hand detected · " +
        (packet.open ? "Open" :
         packet.fist ? "Fist" : "Moving");
    else
      status.textContent = "Looking for one hand...";
  }
  catch (error) {
    console.error("Tracking error:", error);
    status.textContent = "Tracking error: " + error.message;
  }
}

startButton.addEventListener("click", startTracking);

switchButton.addEventListener("click", async () => {
  facingMode = facingMode === "environment" ? "user" : "environment";

  running = false;

  try {
    await startCamera();
    running = true;
    lastVideoTime = -1;
    requestAnimationFrame(updateTracking);
  }
  catch (error) {
    status.textContent = "Camera switch failed: " + error.message;
  }
});

debugButton.addEventListener("click", () => {
  debugVisible = !debugVisible;
  debugButton.textContent =
    debugVisible ? "Hide Hand Points" : "Show Hand Points";
});

window.addEventListener("pagehide", () => {
  running = false;

  if (stream)
    stream.getTracks().forEach(track => track.stop());
});

// BouleCam Studio Pro UI Renderer Logic

// Tauri v2 bridge shim (replaces Electron preload.js seamlessly)
if (!window.boulecam && window.__TAURI__ && window.__TAURI__.core) {
  const { invoke } = window.__TAURI__.core;
  const listen = window.__TAURI__.event ? window.__TAURI__.event.listen : null;
  window.boulecam = {
    platform: 'win32',
    version: '1.4.13',
    getDisplays: () => invoke('get_displays'),
    getProjectorState: () => invoke('get_projector_state'),
    toggleProjector: ({ displayId, camId }) => invoke('toggle_projector', { displayId, camId }),
    onProjectorStateChanged: (callback) => {
      if (listen) {
        listen('projector-state-changed', (event) => callback(event.payload));
      }
    }
  };
}

const API_BASE = 'http://127.0.0.1:8095';

// Persistent Individual Camera Profiles (Storage per device/ID)
const DEFAULT_CAM_SETTINGS = {
  isMirrored: false,
  manualRotation: 0,
  currentLens: 0, // 0 = back, 1 = front
  isTorchOn: false,
  isMicEnabled: true,
  micGainDb: 0,
  isAmbientMic: true,
  isDimScreenActive: false,
  isoIndex: 0,
  evValue: 0,
  shutterIndex: 0,
  wbIndex: 0,
  isAutoAF: true,
  focusValue: 0
};

let isConnected = false;
let activeCamId = 1;
let currentLens = 0;
let isTorchOn = false;
let isMicEnabled = true;
let micGainDb = 0;
let isAmbientMicMode = true;
let isAutoAF = true;
let isMirrored = false;
let manualRotation = 0;
let isDimScreenActive = false;
let lastDevicesList = [];
let unlinkedCamIds = new Set();

// WiFi dropout grace: keep showing stream for this many ms after last real connection
const WIFI_GRACE_MS = 3500; // 3.5 seconds — covers brief WiFi reconnects and TCP retries
let lastConnectedTimestamp = 0;
let lastFrameReceivedAt = 0;

function loadCustomNames() {
  try {
    const raw = localStorage.getItem('boulecam_custom_names');
    return raw ? JSON.parse(raw) : {};
  } catch (e) {
    return {};
  }
}

function saveCustomNames(names) {
  try {
    localStorage.setItem('boulecam_custom_names', JSON.stringify(names));
  } catch (e) {}
}

const customCamNames = loadCustomNames();

let toastTimeout = null;
function showToast(message, duration = 2500) {
  const toast = document.getElementById('toast-notify');
  const toastMsg = document.getElementById('toast-msg');
  if (!toast || !toastMsg) return;
  toastMsg.textContent = message;
  toast.style.display = 'block';
  if (toastTimeout) clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => {
    toast.style.display = 'none';
  }, duration);
}

function renderMicModeUI(isAmbient) {
  isAmbientMicMode = isAmbient;
  const btnMain = document.getElementById('btn-mic-mode-main');
  const btnAmbient = document.getElementById('btn-mic-mode-ambient');
  const badgeMode = document.getElementById('badge-mic-mode');
  const descMode = document.getElementById('desc-mic-mode');
  const toggleAmbientModal = document.getElementById('toggle-audio-ambient-mode');

  if (btnMain) {
    btnMain.classList.toggle('active', !isAmbient);
  }
  if (btnAmbient) {
    btnAmbient.classList.toggle('active', isAmbient);
    btnAmbient.classList.toggle('ambient', isAmbient);
  }
  if (badgeMode) {
    badgeMode.textContent = isAmbient ? 'Captura de Ambiente' : 'Principal';
    badgeMode.style.background = isAmbient ? 'rgba(16, 185, 129, 0.16)' : 'rgba(0, 229, 255, 0.12)';
    badgeMode.style.color = isAmbient ? '#34d399' : 'var(--accent-cyan)';
  }
  if (descMode) {
    descMode.textContent = isAmbient
      ? '🌐 Captura de ambiente y voces de congregación (Low-Cut 80Hz + presencia vocal +4dB).'
      : '🎙️ Respuesta plana completa (0 dB). Ideal si el teléfono es la única fuente de audio.';
  }
  if (toggleAmbientModal) {
    toggleAmbientModal.checked = isAmbient;
  }
}

async function setMicAmbientMode(wantAmbient) {
  renderMicModeUI(wantAmbient);
  saveCurrentConfig({ isAmbientMic: wantAmbient });
  try {
    await fetch(`${API_BASE}/api/mic/mode?cam=${activeCamId}&mode=${wantAmbient ? 'ambient' : 'main'}`, { method: 'POST' });
  } catch (err) {}
  showToast(wantAmbient
    ? '🌐 Captura de Ambiente activada (Voces de congregación + Low-Cut 80Hz)'
    : '🎙️ Modo Micrófono Principal activado (Respuesta Plana)'
  );
}

function getDeviceKey(camId, deviceName) {
  if (deviceName && deviceName.trim() && deviceName !== 'Móvil' && deviceName !== 'Desconocido' && deviceName !== 'Sin conexión') {
    return 'dev_' + deviceName.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  }
  return 'cam_' + camId;
}

function getDeviceDisplayName(camId, dev) {
  const d = dev || (lastDevicesList || []).find(x => x.id === camId);
  if (!d) {
    return customCamNames[camId] || `Cam ${camId}`;
  }

  // 1. Device-specific custom name (keyed by device's uniqueId)
  if (d.uniqueId && customCamNames[d.uniqueId]) {
    return customCamNames[d.uniqueId];
  }

  // 2. If slot is locked, use the locked custom slot name
  if (d.isLocked) {
    if (customCamNames[d.id]) return customCamNames[d.id];
    if (d.name && d.name.trim() && d.name !== 'Móvil' && d.name !== 'Desconocido' && d.name !== 'BouleCam Mobile') {
      return d.name.trim();
    }
  }

  // 3. Unlocked device: NEVER use a stale numerical slot-based name!
  // Always use the real device name sent by Android (e.g. "Samsung SM-T500", "Redmi Note 10")
  if (d.name && d.name.trim() && d.name !== 'Móvil' && d.name !== 'Desconocido' && d.name !== 'BouleCam Mobile') {
    return d.name.trim();
  }

  return `Cam ${d.id}`;
}

function loadAllConfigs() {
  try {
    const raw = localStorage.getItem('boulecam_devices_v2');
    return raw ? JSON.parse(raw) : {};
  } catch (e) {
    return {};
  }
}

function saveAllConfigs(configs) {
  try {
    localStorage.setItem('boulecam_devices_v2', JSON.stringify(configs));
  } catch (e) {}
}

const allConfigs = loadAllConfigs();

function getActiveConfig() {
  const currentDev = lastDevicesList.find(d => d.id === activeCamId);
  const key = getDeviceKey(activeCamId, currentDev?.name);
  if (!allConfigs[key]) {
    allConfigs[key] = { ...DEFAULT_CAM_SETTINGS };
  }
  return allConfigs[key];
}

function saveCurrentConfig(partial) {
  const currentDev = lastDevicesList.find(d => d.id === activeCamId);
  const key = getDeviceKey(activeCamId, currentDev?.name);
  allConfigs[key] = { ...getActiveConfig(), ...partial };
  saveAllConfigs(allConfigs);
}

// DOM Elements
const statusDot = document.getElementById('status-dot');
const statusText = document.getElementById('status-text');
const placeholderBox = document.getElementById('placeholder-box');
const liveStreamImg = document.getElementById('live-stream-img');
const cameraSelectorBar = document.getElementById('camera-selector-bar');

// Top Badges
const badgeResolution = document.getElementById('badge-resolution');
const badgeFps = document.getElementById('badge-fps');
const badgeLatency = document.getElementById('badge-latency');
const badgeBitrate = document.getElementById('badge-bitrate');
const badgeDevice = document.getElementById('badge-device');
const badgeMode = document.getElementById('badge-mode');

let currentTargetFps = parseInt(localStorage.getItem('boulecam_target_fps') || '60', 10);
let currentTargetRes = localStorage.getItem('boulecam_target_res') || '1920x1080';

async function setResolutionAndFps(resStr, fpsVal) {
  currentTargetRes = resStr || currentTargetRes;
  currentTargetFps = fpsVal || currentTargetFps;
  localStorage.setItem('boulecam_target_fps', currentTargetFps.toString());
  localStorage.setItem('boulecam_target_res', currentTargetRes);

  const [wStr, hStr] = currentTargetRes.split('x');
  const w = parseInt(wStr || '1920', 10);
  const h = parseInt(hStr || '1080', 10);

  try {
    const res = await fetch(`${API_BASE}/api/resolution?cam=${activeCamId}&w=${w}&h=${h}&fps=${currentTargetFps}`, { method: 'POST' });
    if (res.ok) {
      showToast(`⚡ Tasa de cuadros configurada a ${currentTargetFps} FPS (${w}x${h})`);
    }
  } catch (e) {
    console.error('Error changing resolution/fps:', e);
  }

  const fpsSelect = document.getElementById('settings-fps-select');
  if (fpsSelect) fpsSelect.value = currentTargetFps.toString();
  const resSelect = document.getElementById('settings-res-select');
  if (resSelect) resSelect.value = currentTargetRes;
}

// Floating Dock Buttons
const btnFlip = document.getElementById('btn-flip');
const btnTorch = document.getElementById('btn-torch');
const btnMic = document.getElementById('btn-mic');
const btnMirror = document.getElementById('btn-mirror');
const btnRotate180 = document.getElementById('btn-rotate-180');
const btnDimScreen = document.getElementById('btn-dim-screen');

// Circular Sliding Toggle (USB / WiFi)
const modeToggle = document.getElementById('mode-toggle');
const toggleKnob = document.getElementById('toggle-knob');
const knobIcon = document.getElementById('knob-icon');

// Sliders & Controls
const sliderIso = document.getElementById('slider-iso');
const valIso = document.getElementById('val-iso');
const sliderEv = document.getElementById('slider-ev');
const valEv = document.getElementById('val-ev');
const sliderShutter = document.getElementById('slider-shutter');
const valShutter = document.getElementById('val-shutter');
const sliderWb = document.getElementById('slider-wb');
const valWb = document.getElementById('val-wb');
const btnAfToggle = document.getElementById('btn-af-toggle');
const sliderFocus = document.getElementById('slider-focus');

// Maps
const ISO_VALUES = [-1, 100, 200, 400, 800, 1600, 3200];
const SHUTTER_VALUES = [
  { label: 'Auto', ns: -1 },
  { label: '1/4000s', ns: 250000 },
  { label: '1/2000s', ns: 500000 },
  { label: '1/1000s', ns: 1000000 },
  { label: '1/500s', ns: 2000000 },
  { label: '1/250s', ns: 4000000 },
  { label: '1/125s', ns: 8000000 },
  { label: '1/60s', ns: 16666666 }
];
const WB_LABELS = ['Auto', 'Incand. (3200K)', 'Fluor. (4000K)', 'Luz de día (5500K)', 'Nublado (6500K)', 'Sombra (7500K)'];
const WB_MODES = [0, 1, 2, 3, 4, 5];

let isStreamingActive = false;
let isFetchingFrame = false;

// Send command to C++ Backend Daemon
async function sendCommand(action, intParam = 0, longParam = 0, floatParam = 0.0) {
  try {
    const resp = await fetch(`${API_BASE}/api/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action,
        intParam,
        longParam,
        floatParam,
        deviceId: activeCamId
      })
    });
    return await resp.json();
  } catch (err) {
    return null;
  }
}

// Apply active camera's individual config to UI & hardware
function applyActiveConfigToUI(syncHardware = true) {
  const cfg = getActiveConfig();

  isMirrored = !!cfg.isMirrored;
  manualRotation = cfg.manualRotation || 0;
  currentLens = cfg.currentLens || 0;
  isTorchOn = !!cfg.isTorchOn;
  isMicEnabled = cfg.isMicEnabled !== false;
  isDimScreenActive = !!cfg.isDimScreenActive;
  isAutoAF = cfg.isAutoAF !== false;

  // Video transform & OBS URL
  applyVideoTransform();

  // Floating dock button states
  if (btnMirror) btnMirror.classList.toggle('active-cyan', isMirrored);
  if (btnRotate180) btnRotate180.classList.toggle('active-cyan', manualRotation !== 0);
  if (btnFlip) btnFlip.classList.toggle('active', currentLens === 1);
  if (btnTorch) btnTorch.classList.toggle('active-torch', isTorchOn);
  if (btnMic) btnMic.classList.toggle('muted', !isMicEnabled);
  const toggleAudio = document.getElementById('toggle-audio');
  if (toggleAudio) toggleAudio.checked = isMicEnabled;

  // Mic gain slider & label
  const sliderMicGain = document.getElementById('slider-mic-gain');
  const valMicGain = document.getElementById('val-mic-gain');
  micGainDb = (cfg.micGainDb !== undefined) ? cfg.micGainDb : 0;
  if (sliderMicGain) sliderMicGain.value = micGainDb;
  if (valMicGain) {
    valMicGain.textContent = micGainDb > 0 ? `+${micGainDb.toFixed(1)} dB` : `${micGainDb.toFixed(1)} dB`;
  }

  // Mic mode state (Ambiente by default vs Principal)
  isAmbientMicMode = (cfg.isAmbientMic !== undefined) ? cfg.isAmbientMic : true;
  renderMicModeUI(isAmbientMicMode);

  if (btnDimScreen) {
    btnDimScreen.classList.toggle('active-dim', isDimScreenActive);
    btnDimScreen.title = isDimScreenActive
      ? 'Atenuar pantalla ACTIVA en móvil (Clic para restaurar brillo)'
      : 'Atenuar pantalla (Brillo mínimo del móvil)';
  }

  // Sliders & Values
  if (sliderIso) {
    sliderIso.value = cfg.isoIndex || 0;
    const isoVal = ISO_VALUES[cfg.isoIndex || 0];
    if (valIso) valIso.textContent = isoVal === -1 ? 'Auto' : `ISO ${isoVal}`;
  }

  if (sliderEv) {
    sliderEv.value = cfg.evValue || 0;
    const evVal = cfg.evValue || 0;
    if (valEv) valEv.textContent = evVal === 0 ? '0.0 EV' : (evVal > 0 ? `+${evVal * 0.5} EV` : `${evVal * 0.5} EV`);
  }

  if (sliderShutter) {
    sliderShutter.value = cfg.shutterIndex || 0;
    const shVal = SHUTTER_VALUES[cfg.shutterIndex || 0];
    if (valShutter && shVal) valShutter.textContent = shVal.label;
  }

  if (sliderWb) {
    sliderWb.value = cfg.wbIndex || 0;
    if (valWb) valWb.textContent = WB_LABELS[cfg.wbIndex || 0] || 'Auto';
  }

  if (btnAfToggle) {
    btnAfToggle.classList.toggle('active', isAutoAF);
    btnAfToggle.textContent = isAutoAF ? 'AF Auto' : 'Manual';
  }
  if (sliderFocus) {
    sliderFocus.disabled = isAutoAF;
    sliderFocus.value = cfg.focusValue || 0;
  }

  // Synchronize state with camera hardware if online
  if (syncHardware && isConnected) {
    sendCommand(1, currentLens);
    sendCommand(2, isTorchOn ? 1 : 0);
    sendCommand(8, isMicEnabled ? 1 : 0);
    sendCommand(10, isDimScreenActive ? 1 : 0);
    sendCommand(12, isMirrored ? 1 : 0);
    if ((cfg.isoIndex || 0) > 0) sendCommand(3, ISO_VALUES[cfg.isoIndex]);
    if ((cfg.evValue || 0) !== 0) sendCommand(5, cfg.evValue);
    if ((cfg.shutterIndex || 0) > 0) sendCommand(4, 0, SHUTTER_VALUES[cfg.shutterIndex].ns);
    if ((cfg.wbIndex || 0) > 0) sendCommand(6, WB_MODES[cfg.wbIndex]);
    if (!isAutoAF) sendCommand(7, 1, 0, (cfg.focusValue || 0) / 100.0);
  }
}

async function selectCamera(camId) {
  if (activeCamId === camId) return;
  activeCamId = camId;
  lastActiveDeviceId = camId; // Sync so polling doesn't override manual selection
  isFetchingFrame = false; // Reset in-flight state immediately for snappy tab response
  try {
    await fetch(`${API_BASE}/api/select_cam?cam=${camId}`, { method: 'POST' });
  } catch (err) {}
  applyActiveConfigToUI(true);
  startStreamingLoop();
}

function applyVideoTransform() {
  const cfg = getActiveConfig();
  const rot = (cfg.manualRotation || 0) % 360;
  const isFront = (cfg.currentLens === 1 || currentLens === 1);
  // Front camera naturally mirrors (selfie mode). If isMirrored is toggled, it inverts it.
  const shouldMirror = isFront ? !cfg.isMirrored : !!cfg.isMirrored;
  const scale = shouldMirror ? -1 : 1;
  liveStreamImg.style.transform = `rotate(${rot}deg) scaleX(${scale})`;
  updateObsBox(activeCamId);

  // Sync live transform directly with C++ backend and OBS Browser Source in real-time
  fetch(`${API_BASE}/api/cam_transform?cam=${activeCamId}&mirror=${shouldMirror ? 1 : 0}&rot=${rot}`, { method: 'POST' }).catch(() => {});
}

function updateObsBox(camId) {
  const inputObsUrl = document.getElementById('input-obs-url');
  const lblDshowCam = document.getElementById('lbl-dshow-cam-name');
  const lblDshowAudio = document.getElementById('lbl-dshow-audio-name');
  const obsCamBadge = document.getElementById('obs-cam-badge');
  const obsLockBadge = document.getElementById('obs-lock-badge');
  const settingsObsCamBadge = document.getElementById('settings-obs-cam-badge');
  if (inputObsUrl) {
    inputObsUrl.value = `${API_BASE}/obs/${camId}`;
  }
  const dev = (lastDevicesList || []).find(d => d.id === camId);
  const displayName = getDeviceDisplayName(camId, dev);
  const hasRealDevice = !!(dev && (dev.connected !== false || dev.isLocked));
  if (lblDshowCam) {
    lblDshowCam.textContent = hasRealDevice ? `BouleCam (${displayName})` : 'Sin dispositivos vinculados o activos';
  }
  if (lblDshowAudio) {
    lblDshowAudio.textContent = hasRealDevice ? `BouleCam Audio (${displayName})` : 'BouleCam Audio';
  }
  const label = (displayName && displayName !== `Cam ${camId}`) ? `Cam ${camId} (${displayName})` : `Cam ${camId}`;
  if (obsCamBadge) obsCamBadge.textContent = label;
  if (settingsObsCamBadge) settingsObsCamBadge.textContent = label;
  if (obsLockBadge) {
    if (dev && dev.isLocked) {
      obsLockBadge.textContent = '🔒 Vinculada';
      obsLockBadge.style.color = '#fef08a';
      obsLockBadge.style.borderColor = 'rgba(234, 179, 8, 0.4)';
      obsLockBadge.style.background = 'rgba(234, 179, 8, 0.15)';
    } else {
      obsLockBadge.textContent = '🔓 Dinámica';
      obsLockBadge.style.color = 'var(--text-muted)';
      obsLockBadge.style.borderColor = 'rgba(255, 255, 255, 0.1)';
      obsLockBadge.style.background = 'transparent';
    }
  }
}

let currentUnlinkTargetId = null;
let currentEditTargetId = null;

function setupModals() {
  // Modal Settings & Input Sources
  const btnSettings = document.getElementById('btn-settings');
  const modalSettings = document.getElementById('modal-settings');
  const modalSettingsClose = document.getElementById('modal-settings-close');
  const modalSettingsDone = document.getElementById('modal-settings-done');

  const openSettingsModal = () => {
    if (modalSettings) {
      updateObsBox(activeCamId);
      const tAudio = document.getElementById('toggle-audio');
      if (tAudio) tAudio.checked = isMicEnabled;

      const fpsSelect = document.getElementById('settings-fps-select');
      if (fpsSelect) fpsSelect.value = currentTargetFps.toString();
      const resSelect = document.getElementById('settings-res-select');
      if (resSelect) resSelect.value = currentTargetRes;

      modalSettings.style.display = 'flex';
    }
  };

  const fpsSelect = document.getElementById('settings-fps-select');
  if (fpsSelect) {
    fpsSelect.addEventListener('change', (e) => {
      const val = parseInt(e.target.value, 10);
      setResolutionAndFps(currentTargetRes, val);
    });
  }

  const resSelect = document.getElementById('settings-res-select');
  if (resSelect) {
    resSelect.addEventListener('change', (e) => {
      const val = e.target.value;
      setResolutionAndFps(val, currentTargetFps);
    });
  }

  const closeSettingsModal = () => {
    if (modalSettings) modalSettings.style.display = 'none';
  };

  if (btnSettings) btnSettings.addEventListener('click', openSettingsModal);
  if (modalSettingsClose) modalSettingsClose.addEventListener('click', closeSettingsModal);
  if (modalSettingsDone) modalSettingsDone.addEventListener('click', closeSettingsModal);
  if (modalSettings) {
    modalSettings.addEventListener('click', (e) => {
      if (e.target === modalSettings) closeSettingsModal();
    });
  }

  // Circular (i) OBS Tooltip toggle
  const obsTooltipBtn = document.getElementById('obs-tooltip-btn');
  const obsTooltipContainer = document.getElementById('obs-tooltip-container');
  if (obsTooltipBtn && obsTooltipContainer) {
    obsTooltipBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      obsTooltipContainer.classList.toggle('active');
    });
    document.addEventListener('click', (e) => {
      if (!obsTooltipContainer.contains(e.target)) {
        obsTooltipContainer.classList.remove('active');
      }
    });
  }

  // Modal Edit Cam
  const modalEdit = document.getElementById('modal-edit-cam');
  const modalEditClose = document.getElementById('modal-edit-close');
  const modalEditCancel = document.getElementById('modal-edit-cancel');
  const modalEditSave = document.getElementById('modal-edit-save');
  const editCamNumber = document.getElementById('edit-cam-number');
  const editCamName = document.getElementById('edit-cam-name');

  const closeEditModal = () => {
    if (modalEdit) modalEdit.style.display = 'none';
    currentEditTargetId = null;
  };

  if (modalEditClose) modalEditClose.addEventListener('click', closeEditModal);
  if (modalEditCancel) modalEditCancel.addEventListener('click', closeEditModal);
  if (modalEdit) {
    modalEdit.addEventListener('click', (e) => {
      if (e.target === modalEdit) closeEditModal();
    });
  }

  if (modalEditSave) {
    modalEditSave.addEventListener('click', async () => {
      if (!currentEditTargetId) return;
      const targetId = currentEditTargetId;
      const newNum = parseInt(editCamNumber.value);
      const newName = editCamName.value.trim();
      const editCamLock = document.getElementById('edit-cam-lock');
      const isLockedCheck = editCamLock ? editCamLock.checked : false;
      const dev = (lastDevicesList || []).find(d => d.id === newNum || d.id === targetId);
      const finalUid = dev?.uniqueId || '';

      // Update name
      if (newName) {
        if (finalUid) {
          customCamNames[finalUid] = newName;
        }
        if (isLockedCheck) {
          customCamNames[newNum] = newName;
        } else {
          // Unlocked: remove slot-based key so other devices connecting to this slot don't inherit it
          delete customCamNames[newNum];
          delete customCamNames[targetId];
        }
        saveCustomNames(customCamNames);
        await fetch(`${API_BASE}/api/rename_cam?cam=${targetId}&name=${encodeURIComponent(newName)}`, { method: 'POST' }).catch(() => {});
      } else {
        if (finalUid) delete customCamNames[finalUid];
        delete customCamNames[targetId];
        delete customCamNames[newNum];
        saveCustomNames(customCamNames);
      }

      // Reassign / Swap if number changed
      if (newNum !== targetId) {
        try {
          await fetch(`${API_BASE}/api/swap_cams?camA=${targetId}&camB=${newNum}`, { method: 'POST' });
        } catch (e) {}

        if (isLockedCheck && customCamNames[targetId] && !customCamNames[newNum]) {
          customCamNames[newNum] = customCamNames[targetId];
          delete customCamNames[targetId];
          saveCustomNames(customCamNames);
        }

        if (activeCamId === targetId) {
          activeCamId = newNum;
        }
      }

      // Update lock state if checkbox exists
      const finalName = newName || (finalUid && customCamNames[finalUid]) || (isLockedCheck && customCamNames[newNum]) || dev?.name || `Cam ${newNum}`;
      try {
        await fetch(`${API_BASE}/api/lock_cam?cam=${newNum}&lock=${isLockedCheck ? 1 : 0}&uid=${encodeURIComponent(finalUid)}&name=${encodeURIComponent(finalName)}`, { method: 'POST' });
      } catch (e) {}

      closeEditModal();
      showToast(`✓ Dispositivo guardado como BouleCam (${finalName})${isLockedCheck ? ' 🔒' : ''}`);
      pollStatus();
    });
  }

  // Modal Unlink Cam
  const modalUnlink = document.getElementById('modal-unlink-cam');
  const modalUnlinkClose = document.getElementById('modal-unlink-close');
  const modalUnlinkCancel = document.getElementById('modal-unlink-cancel');
  const modalUnlinkConfirm = document.getElementById('modal-unlink-confirm');

  const closeUnlinkModal = () => {
    if (modalUnlink) modalUnlink.style.display = 'none';
    currentUnlinkTargetId = null;
  };

  if (modalUnlinkClose) modalUnlinkClose.addEventListener('click', closeUnlinkModal);
  if (modalUnlinkCancel) modalUnlinkCancel.addEventListener('click', closeUnlinkModal);
  if (modalUnlink) {
    modalUnlink.addEventListener('click', (e) => {
      if (e.target === modalUnlink) closeUnlinkModal();
    });
  }

  if (modalUnlinkConfirm) {
    modalUnlinkConfirm.addEventListener('click', async () => {
      if (!currentUnlinkTargetId) return;
      const idToUnlink = currentUnlinkTargetId;
      unlinkedCamIds.add(idToUnlink);

      try {
        await fetch(`${API_BASE}/api/disconnect_cam?cam=${idToUnlink}`, { method: 'POST' });
      } catch (e) {}

      closeUnlinkModal();
      showToast(`Dispositivo desvinculado (Cam ${idToUnlink})`);

      // If active cam was unlinked, switch to another remaining cam
      const remaining = (lastDevicesList || []).filter(d => d.id !== idToUnlink && !unlinkedCamIds.has(d.id));
      if (remaining.length > 0) {
        selectCamera(remaining[0].id);
      } else {
        activeCamId = 1;
        updateObsBox(1);
        applyActiveConfigToUI(false);
      }

      pollStatus();
    });
  }
}

function openEditModal(camId) {
  const modalEdit = document.getElementById('modal-edit-cam');
  const editCamNumber = document.getElementById('edit-cam-number');
  const editCamName = document.getElementById('edit-cam-name');
  const editCamDeviceId = document.getElementById('edit-cam-device-id');
  const editCamLock = document.getElementById('edit-cam-lock');
  if (!modalEdit || !editCamNumber || !editCamName) return;

  currentEditTargetId = camId;
  const dev = (lastDevicesList || []).find(d => d.id === camId);
  const activeDevices = (lastDevicesList || []).filter(d => !unlinkedCamIds.has(d.id));

  if (editCamDeviceId) {
    editCamDeviceId.textContent = dev?.uniqueId ? dev.uniqueId : 'Detectando por conexión...';
  }
  if (editCamLock) {
    editCamLock.checked = !!dev?.isLocked;
  }

  // Build options for select
  let selectHtml = '';
  const maxChannels = Math.max(activeDevices.length + 1, 4);
  for (let i = 1; i <= maxChannels; i++) {
    const occupant = activeDevices.find(d => d.id === i);
    let label = `Cam ${i}`;
    if (i === camId) {
      label += ' (Actual)';
    } else if (occupant) {
      const occName = getDeviceDisplayName(occupant.id, occupant);
      label += ` (Intercambiar con ${occName})`;
    } else {
      label += ' (Canal libre)';
    }
    selectHtml += `<option value="${i}" ${i === camId ? 'selected' : ''}>${label}</option>`;
  }
  editCamNumber.innerHTML = selectHtml;
  editCamName.value = (dev?.uniqueId && customCamNames[dev.uniqueId]) ||
                      (dev?.isLocked && customCamNames[camId]) ||
                      (dev?.name && dev.name !== 'Móvil' && dev.name !== 'Desconocido' && dev.name !== 'BouleCam Mobile' ? dev.name : '');
  modalEdit.style.display = 'flex';
}

function openUnlinkModal(camId) {
  const modalUnlink = document.getElementById('modal-unlink-cam');
  const modalUnlinkText = document.getElementById('modal-unlink-text');
  if (!modalUnlink) return;

  currentUnlinkTargetId = camId;
  const dev = (lastDevicesList || []).find(d => d.id === camId);
  const devName = getDeviceDisplayName(camId, dev);

  if (modalUnlinkText) {
    modalUnlinkText.textContent = `¿Seguro que deseas desvincular ${devName} (Cam ${camId})? Se cerrará su conexión y se dejará de usar en BouleCam.`;
  }
  modalUnlink.style.display = 'flex';
}

let lastRenderedTabsFingerprint = '';
const syncedBackendCustomNames = new Map();

// Render dynamic camera selector tabs
function renderDeviceTabs(devices, activeId) {
  if (!cameraSelectorBar) return;
  lastDevicesList = devices || [];

  // Sync any saved custom name in localStorage to C++ backend so DirectShow registry matches immediately
  for (const d of lastDevicesList) {
    if (d && d.id && d.uniqueId && customCamNames[d.uniqueId]) {
      const wantedName = customCamNames[d.uniqueId].trim();
      if (wantedName && d.name !== wantedName && syncedBackendCustomNames.get(d.id) !== wantedName) {
        syncedBackendCustomNames.set(d.id, wantedName);
        fetch(`${API_BASE}/api/rename_cam?cam=${d.id}&name=${encodeURIComponent(wantedName)}`, { method: 'POST' }).catch(() => {});
      }
    }
  }

  let availableDevices = (devices || []).filter(d => !unlinkedCamIds.has(d.id));

  const hasRecentFrames = (Date.now() - lastFrameReceivedAt) < 2500;
  if (availableDevices.length === 0 && hasRecentFrames) {
    const devName = (statusText && statusText.textContent.startsWith('Conectado: ') && statusText.textContent.length > 11)
      ? statusText.textContent.substring(11).trim()
      : (customCamNames[activeId] || `Cam ${activeId}`);
    availableDevices = [{
      id: activeId,
      name: devName,
      connected: true,
      isLocked: false
    }];
  }

  // Fingerprint state of all tabs: skip innerHTML rebuild if identical to stop hover flicker
  const currentFingerprint = availableDevices.length === 0
    ? 'empty'
    : availableDevices.map(d => 
        `${d.id}:${d.id === activeId}:${!!d.isLocked}:${d.connected !== false}:${d.isVertical}:${d.batteryLevel}:${getDeviceDisplayName(d.id, d)}`
      ).join('|');

  if (currentFingerprint === lastRenderedTabsFingerprint && cameraSelectorBar.children.length > 0) {
    updateObsBox(activeId);
    return;
  }
  lastRenderedTabsFingerprint = currentFingerprint;

  if (availableDevices.length === 0) {
    cameraSelectorBar.innerHTML = `
      <div class="cam-tab active" data-cam-id="1">
        <span class="cam-tab-dot" style="background:var(--accent-orange); box-shadow:none;"></span>
        <span class="cam-tab-name">📹 Esperando dispositivo...</span>
      </div>
    `;
    updateObsBox(1);
    return;
  }

  const html = availableDevices.map(d => {
    const isActive = d.id === activeId;
    const isLocked = !!d.isLocked;
    const isOffline = d.connected === false;
    const isVert = d.isVertical ? ' (Vertical)' : '';
    const name = getDeviceDisplayName(d.id, d);
    const bLevel = (d.batteryLevel !== undefined && d.batteryLevel >= 0) ? d.batteryLevel : -1;
    const bTag = bLevel >= 0 ? ` [${bLevel}%${d.isCharging ? '⚡' : ''}]` : '';
    const offlineSuffix = isOffline ? ' (Offline)' : '';
    const lockBadge = isLocked ? ' 🔒' : '';

    return `
      <div class="cam-tab ${isActive ? 'active' : ''} ${isLocked ? 'locked' : ''} ${isOffline ? 'offline' : ''}" data-cam-id="${d.id}" title="Dispositivo en OBS / Zoom: BouleCam (${name})">
        <span class="cam-tab-dot"></span>
        <span class="cam-tab-name">📹 ${name}${bTag}${offlineSuffix}${isVert}${lockBadge}</span>
        <div class="cam-tab-actions">
          <button class="cam-tab-lock-btn ${isLocked ? 'locked' : ''}" data-cam-id="${d.id}" title="${isLocked ? 'Dispositivo vinculado permanentemente (visible siempre en OBS/Zoom). Clic para desvincular fijación' : 'Mantener vinculado permanentemente este dispositivo en OBS/Zoom'}">${isLocked ? '🔒' : '🔓'}</button>
          <button class="cam-tab-edit-btn" data-cam-id="${d.id}" title="Renombrar dispositivo o cambiar orden de canal">✏️</button>
          <button class="cam-tab-close-btn" data-cam-id="${d.id}" title="Desconectar y quitar este dispositivo">✕</button>
        </div>
      </div>
    `;
  }).join('');

  cameraSelectorBar.innerHTML = html;

  const tabs = cameraSelectorBar.querySelectorAll('.cam-tab');
  tabs.forEach(tab => {
    tab.addEventListener('click', (e) => {
      if (e.target.closest('.cam-tab-edit-btn') || e.target.closest('.cam-tab-close-btn') || e.target.closest('.cam-tab-lock-btn')) {
        return;
      }
      const id = parseInt(tab.getAttribute('data-cam-id'));
      selectCamera(id);
    });
  });

  const lockBtns = cameraSelectorBar.querySelectorAll('.cam-tab-lock-btn');
  lockBtns.forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = parseInt(btn.getAttribute('data-cam-id'));
      const dev = (lastDevicesList || []).find(d => d.id === id);
      const newLockState = !dev?.isLocked;
      const devName = getDeviceDisplayName(id, dev);
      const devUid = dev?.uniqueId || '';

      if (!newLockState) {
        delete customCamNames[id];
        saveCustomNames(customCamNames);
      } else {
        customCamNames[id] = devName;
        if (devUid) customCamNames[devUid] = devName;
        saveCustomNames(customCamNames);
      }

      try {
        const resp = await fetch(`${API_BASE}/api/lock_cam?cam=${id}&lock=${newLockState ? 1 : 0}&uid=${encodeURIComponent(devUid)}&name=${encodeURIComponent(devName)}`, { method: 'POST' });
        const resJson = await resp.json().catch(() => ({ status: 'error' }));
        if (resJson.status === 'ok') {
          showToast(newLockState ? `🔒 BouleCam (${devName}) vinculada permanentemente` : `🔓 BouleCam (${devName}) en modo dinámico (solo visible al conectarse)`);
        } else {
          showToast('Error al actualizar bloqueo');
        }
        pollStatus();
      } catch (err) {
        showToast('Error al actualizar bloqueo');
      }
    });
  });

  const editBtns = cameraSelectorBar.querySelectorAll('.cam-tab-edit-btn');
  editBtns.forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = parseInt(btn.getAttribute('data-cam-id'));
      openEditModal(id);
    });
  });

  const closeBtns = cameraSelectorBar.querySelectorAll('.cam-tab-close-btn');
  closeBtns.forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = parseInt(btn.getAttribute('data-cam-id'));
      openUnlinkModal(id);
    });
  });

  updateObsBox(activeId);
}

// Polling daemon status every 500ms
async function pollStatus() {
  let data = null;
  try {
    const res = await fetch(`${API_BASE}/api/status`, { cache: 'no-store' });
    if (res.ok) {
      data = await res.json();
    }
  } catch (err) {
    // HTTP service briefly unreachable during restart or high network load
  }

  if (data) {
    try {
      updateUIStatus(data);
    } catch (uiErr) {
      console.error('Error executing updateUIStatus:', uiErr);
    }
  } else {
    updateUIStatus({
      connected: false,
      fps: 0,
      latencyMs: 0,
      bitrateKbps: 0,
      deviceName: 'BouleCam Service desconectado',
      localIps: [],
      devices: []
    });
  }
}

let lastActiveDeviceId = null;

function updateUIStatus(data) {
  const now = Date.now();
  const hasRecentFrames = (now - lastFrameReceivedAt) < 2500;

  const availableDevices = (data.devices || []).filter(d => !unlinkedCamIds.has(d.id));
  let curDev = availableDevices.find(d => d.id === activeCamId) || 
               availableDevices.find(d => d.id === data.activeDeviceId) || 
               availableDevices[0];

  // If live frames are actively arriving for activeCamId, ensure curDev is treated as online
  if (hasRecentFrames) {
    if (!curDev) {
      const fallbackName = (data.deviceName && data.deviceName !== 'Desconectado' && data.deviceName !== 'BouleCam Service desconectado')
        ? data.deviceName
        : (customCamNames[activeCamId] || `Cam ${activeCamId}`);
      curDev = {
        id: activeCamId,
        name: fallbackName,
        connected: true,
        isLocked: false,
        isUsb: (data.activeDeviceIsUsb || data.usbConnected || false),
        ip: data.activeDeviceIp || ''
      };
      if (!availableDevices.some(d => d.id === activeCamId)) {
        availableDevices.push(curDev);
      }
    } else {
      curDev.connected = true;
    }
  }

  const curDevIsOnline = (curDev && curDev.connected !== false) || hasRecentFrames;

  // Connection state is driven by the actively viewed camera or active video frames
  if (curDevIsOnline) {
    lastConnectedTimestamp = now;
    isConnected = true;
  } else if ((now - lastConnectedTimestamp) < WIFI_GRACE_MS) {
    // Still within grace window — keep stream alive visually
    isConnected = true;
  } else {
    isConnected = false;
  }

  if (curDev && !curDevIsOnline && curDev.isLocked && !isConnected && !hasRecentFrames) {
    statusDot.classList.remove('connected');
    const devName = getDeviceDisplayName(curDev.id, curDev);
    statusText.textContent = `Esperando a ${devName} 🔒`;
    statusText.style.color = '#eab308';
    liveStreamImg.style.display = 'none';
    placeholderBox.style.display = 'flex';
    const h3 = placeholderBox.querySelector('h3');
    const p = placeholderBox.querySelector('p');
    if (h3) h3.textContent = `BouleCam (${devName}) — Vinculada`;
    if (p) p.textContent = `Esperando reconexión de ${devName}. Su cámara BouleCam (${devName}) se mantiene lista en OBS y Zoom.`;
    if (badgeDevice) badgeDevice.textContent = `${devName} (En espera 🔒)`;
    if (badgeFps) badgeFps.textContent = `-- FPS`;
    if (badgeLatency) badgeLatency.textContent = `-- ms`;
    if (badgeBitrate) badgeBitrate.textContent = `0.0 Mbps`;
    renderDeviceTabs(data.devices, activeCamId);
    startStreamingLoop();
    return;
  }

  if (isConnected && curDev) {
    statusDot.classList.add('connected');
    const devName = getDeviceDisplayName(curDev.id, curDev);
    statusText.textContent = `Conectado: ${devName}`;
    statusText.style.color = 'var(--accent-green)';

    startStreamingLoop();

    // Real Resolution from incoming stream
    const w = curDev.width || data.width || 0;
    const h = curDev.height || data.height || 0;
    const isVert = (curDev.isVertical !== undefined) ? curDev.isVertical : (data.isVertical || (w > 0 && h > 0 && w < h));

    if (w > 0 && h > 0) {
      if (isVert) {
        liveStreamImg.style.aspectRatio = `${Math.min(w, h)}/${Math.max(w, h)}`;
        liveStreamImg.style.objectFit = 'contain';
        liveStreamImg.style.maxHeight = '92vh';
        if (badgeResolution) badgeResolution.textContent = `${Math.min(w, h)}x${Math.max(w, h)} (Vertical)`;
      } else {
        liveStreamImg.style.aspectRatio = `${Math.max(w, h)}/${Math.min(w, h)}`;
        liveStreamImg.style.objectFit = 'contain';
        liveStreamImg.style.maxHeight = '88vh';
        if (badgeResolution) badgeResolution.textContent = `${Math.max(w, h)}x${Math.min(w, h)}`;
      }
    } else {
      if (badgeResolution) badgeResolution.textContent = '--';
    }

    // Real Latency (RTT/2 + decode time)
    const latencyVal = (curDev.latencyMs !== undefined) ? curDev.latencyMs : data.latencyMs;
    const latency = Math.round(latencyVal || 0);
    if (badgeLatency) badgeLatency.textContent = latency > 0 ? `${latency} ms` : `-- ms`;

    // Real FPS
    const fpsVal = (curDev.fps !== undefined) ? curDev.fps : data.fps;
    const fps = Math.round(fpsVal || 0);
    if (badgeFps) badgeFps.textContent = `${fps} FPS`;

    // Real Bitrate (calculated from received network bytes)
    const bitrateVal = (curDev.bitrateKbps !== undefined) ? curDev.bitrateKbps : (data.bitrateKbps || 0);
    if (badgeBitrate) {
      if (bitrateVal >= 1000) {
        badgeBitrate.textContent = `${(bitrateVal / 1000).toFixed(2)} Mbps`;
      } else if (bitrateVal > 0) {
        badgeBitrate.textContent = `${bitrateVal} Kbps`;
      } else {
        badgeBitrate.textContent = `0.0 Mbps`;
      }
    }

    if (badgeDevice) badgeDevice.textContent = devName;

    // Real-time Battery Status
    const badgeBattery = document.getElementById('badge-battery');
    const badgeBatteryIcon = document.getElementById('badge-battery-icon');
    const badgeBatteryPct = document.getElementById('badge-battery-pct');
    const bLevel = (curDev.batteryLevel !== undefined && curDev.batteryLevel >= 0) 
      ? curDev.batteryLevel 
      : (data.batteryLevel !== undefined && data.batteryLevel >= 0 ? data.batteryLevel : -1);
    const isCharging = (curDev.isCharging !== undefined) ? curDev.isCharging : (data.isCharging || false);

    if (badgeBattery) {
      if (bLevel >= 0) {
        badgeBattery.style.display = 'inline-flex';
        if (badgeBatteryPct) badgeBatteryPct.textContent = `${bLevel}%`;
        if (isCharging) {
          if (badgeBatteryIcon) badgeBatteryIcon.textContent = '⚡';
          badgeBattery.style.color = 'var(--accent-cyan)';
          badgeBattery.title = `Batería: ${bLevel}% (Cargando)`;
        } else if (bLevel <= 20) {
          if (badgeBatteryIcon) badgeBatteryIcon.textContent = '🪫';
          badgeBattery.style.color = '#ef4444'; // Red
          badgeBattery.title = `Batería baja: ${bLevel}%`;
        } else if (bLevel <= 45) {
          if (badgeBatteryIcon) badgeBatteryIcon.textContent = '🔋';
          badgeBattery.style.color = '#f59e0b'; // Amber
          badgeBattery.title = `Batería: ${bLevel}%`;
        } else {
          if (badgeBatteryIcon) badgeBatteryIcon.textContent = '🔋';
          badgeBattery.style.color = 'var(--accent-green)'; // Green
          badgeBattery.title = `Batería: ${bLevel}%`;
        }
      } else {
        badgeBattery.style.display = 'none';
      }
    }

    // Real Connection Type (Cable USB vs WiFi) with Sliding Circular Toggle
    const isDeviceUsb = (curDev.isUsb === true);
    const mToggle = document.getElementById('settings-mode-toggle') || modeToggle;
    const kIcon = document.getElementById('settings-knob-icon') || knobIcon;
    const modeHint = document.getElementById('settings-mode-hint');

    if (mToggle) {
      if (isDeviceUsb) {
        mToggle.classList.remove('disabled', 'mode-wifi');
        mToggle.classList.add('mode-usb');
        mToggle.title = '🔌 Conectado por Cable USB (Baja latencia)';
        if (kIcon) kIcon.textContent = '🔌';
        if (modeHint) modeHint.textContent = 'Cable USB (Baja latencia activa)';
        if (badgeMode) {
          badgeMode.textContent = 'USB';
          badgeMode.style.color = 'var(--accent-cyan)';
        }
      } else {
        mToggle.classList.remove('mode-usb');
        mToggle.classList.add('mode-wifi');
        const devIp = curDev.ip || data.activeDeviceIp || 'WiFi';
        mToggle.title = `📶 Conectado por WiFi (${devIp}). Conéctalo por cable a la PC para cambiar a USB.`;
        if (kIcon) kIcon.textContent = '📶';
        if (modeHint) modeHint.textContent = `Wi-Fi (${devIp})`;
        if (badgeMode) {
          badgeMode.textContent = 'WiFi';
          badgeMode.style.color = 'var(--accent-green)';
        }
      }
    }

    // Mic Ambient Mode sync from backend status
    if (curDev && curDev.isAmbientMic !== undefined && curDev.isAmbientMic !== isAmbientMicMode) {
      renderMicModeUI(curDev.isAmbientMic);
    }
  } else {
    if (!hasRecentFrames) {
      statusDot.classList.remove('connected');
      statusText.textContent = 'Esperando conexión...';
      statusText.style.color = 'var(--accent-orange)';
      placeholderBox.style.display = 'flex';
      liveStreamImg.style.display = 'none';

      if (badgeResolution) badgeResolution.textContent = '--';
      if (badgeLatency) badgeLatency.textContent = '-- ms';
      if (badgeFps) badgeFps.textContent = '-- FPS';
      if (badgeBitrate) badgeBitrate.textContent = '-- Mbps';
      if (badgeDevice) badgeDevice.textContent = 'Sin conexión';
      const badgeBattery = document.getElementById('badge-battery');
      if (badgeBattery) badgeBattery.style.display = 'none';
    }

    const lblPcWifiIp = document.getElementById('lbl-pc-wifi-ip');
    if (lblPcWifiIp) {
      const validIps = (data.localIps || []).filter(ip => ip !== '127.0.0.1' && !ip.startsWith('169.254'));
      if (validIps.length > 0) {
        lblPcWifiIp.textContent = `${validIps[0]} (Puerto: 8088)`;
      } else {
        lblPcWifiIp.textContent = 'Esperando conexión de red...';
      }
    }

    const mToggle = document.getElementById('settings-mode-toggle') || modeToggle;
    const kIcon = document.getElementById('settings-knob-icon') || knobIcon;
    const modeHint = document.getElementById('settings-mode-hint');
    if (mToggle) {
      const usbAvailable = (data.usbConnected === true);
      if (usbAvailable) {
        mToggle.classList.remove('disabled', 'mode-wifi');
        mToggle.classList.add('mode-usb');
        mToggle.title = '🔌 Cable USB detectado en la PC';
        if (kIcon) kIcon.textContent = '🔌';
        if (modeHint) modeHint.textContent = 'Cable USB detectado';
        if (badgeMode) badgeMode.textContent = 'USB';
      } else {
        mToggle.classList.remove('mode-usb');
        mToggle.classList.add('mode-wifi');
        mToggle.title = 'Buscando dispositivos por WiFi y USB...';
        if (kIcon) kIcon.textContent = '📶';
        if (modeHint) modeHint.textContent = 'Buscando por Wi-Fi y USB...';
        if (badgeMode) badgeMode.textContent = 'WiFi';
      }
    }
  }

  // Detect active device change from server or fallback if current was unlinked
  const serverActiveId = data.activeDeviceId || 1;

  if (unlinkedCamIds.has(activeCamId) && availableDevices.length > 0) {
    // Current cam was unlinked — switch to the first available one
    activeCamId = availableDevices[0].id;
    lastActiveDeviceId = activeCamId;
    applyActiveConfigToUI(false);
  } else if (!unlinkedCamIds.has(serverActiveId) && serverActiveId !== lastActiveDeviceId) {
    // Server changed the active device (e.g. reconnect) AND the user hasn't manually
    // selected a different camera. Only follow the server if activeCamId matches what
    // we last told the server — i.e. the user hasn't overridden it.
    if (activeCamId === lastActiveDeviceId) {
      lastActiveDeviceId = serverActiveId;
      activeCamId = serverActiveId;
      applyActiveConfigToUI(false);
    } else {
      // User manually picked a camera that differs from server's suggestion: just
      // record the server's value so we don't re-trigger this branch next poll.
      lastActiveDeviceId = serverActiveId;
    }
  }

  // Real-time Hardware Microphone Activity Meter (VU Meter)
  renderAudioMeter(currentSmoothedAudioLevel);

  // Update Multi-Camera Tabs
  renderDeviceTabs(data.devices || [], activeCamId);
}

let currentBlobUrl = null;
let streamingLoopStarted = false;

// Robust, self-healing continuous frame fetcher (never locks up or dies)
async function fetchNextFrame() {
  if (isFetchingFrame) {
    requestAnimationFrame(fetchNextFrame);
    return;
  }

  // If marked offline or disconnected and no recent frames, back off slightly and continue polling smoothly
  const hasRecentFrames = (Date.now() - lastFrameReceivedAt) < 2500;
  if (!isConnected && !hasRecentFrames) {
    setTimeout(() => {
      requestAnimationFrame(fetchNextFrame);
    }, 200);
    return;
  }

  isFetchingFrame = true;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 2000);

  try {
    const res = await fetch(`${API_BASE}/api/snapshot?cam=${activeCamId}`, { signal: controller.signal });
    clearTimeout(timeoutId);

    if (res.status === 200) {
      const blob = await res.blob();
      if (blob.size > 1000) {
        lastFrameReceivedAt = Date.now();
        lastConnectedTimestamp = Date.now();
        const newUrl = URL.createObjectURL(blob);
        liveStreamImg.src = newUrl;
        if (liveStreamImg.style.display !== 'block') {
          liveStreamImg.style.display = 'block';
        }
        if (placeholderBox.style.display !== 'none') {
          placeholderBox.style.display = 'none';
        }

        if (currentBlobUrl) {
          URL.revokeObjectURL(currentBlobUrl);
        }
        currentBlobUrl = newUrl;
      }
    }
  } catch (err) {
    // Timeout or network recovery - ignore and proceed
  } finally {
    clearTimeout(timeoutId);
    isFetchingFrame = false;
    requestAnimationFrame(fetchNextFrame);
  }
}

function startStreamingLoop() {
  if (!streamingLoopStarted) {
    streamingLoopStarted = true;
    requestAnimationFrame(fetchNextFrame);
  }
}

// Setup Interactive Events
function setupEvents() {
  // Circular Sliding Toggle (USB / WiFi)
  if (modeToggle) {
    modeToggle.addEventListener('click', async () => {
      const curDev = (lastDevicesList || []).find(d => d.id === activeCamId);
      if (!curDev) {
        showToast('ℹ️ Esperando conexión de dispositivos...');
        return;
      }

      const wantUsb = !curDev.isUsb;
      if (wantUsb) {
        showToast('Cambiando a modo Cable USB...');
        await sendCommand(11, 1);
      } else {
        showToast('Cambiando a modo Wi-Fi...');
        await sendCommand(11, 0);
      }
      setTimeout(pollStatus, 400);
    });
  }

  // FPS Badge Click: Quick Toggle between 30 and 60 FPS
  if (badgeFps) {
    badgeFps.addEventListener('click', () => {
      const nextFps = (currentTargetFps === 60) ? 30 : 60;
      setResolutionAndFps(currentTargetRes, nextFps);
    });
  }

  // Flip Camera Button (Front / Back Lens)
  if (btnFlip) {
    btnFlip.addEventListener('click', async () => {
      currentLens = currentLens === 0 ? 1 : 0;
      btnFlip.classList.toggle('active', currentLens === 1);
      saveCurrentConfig({ currentLens });
      applyVideoTransform();
      await sendCommand(1, currentLens);
    });
  }

  // Torch / Flash Button
  if (btnTorch) {
    btnTorch.addEventListener('click', async () => {
      isTorchOn = !isTorchOn;
      btnTorch.classList.toggle('active-torch', isTorchOn);
      saveCurrentConfig({ isTorchOn });
      await sendCommand(2, isTorchOn ? 1 : 0);
    });
  }

  // Mic Mute Button
  if (btnMic) {
    btnMic.addEventListener('click', async () => {
      isMicEnabled = !isMicEnabled;
      btnMic.classList.toggle('muted', !isMicEnabled);
      const tAudio = document.getElementById('toggle-audio');
      if (tAudio) tAudio.checked = isMicEnabled;
      saveCurrentConfig({ isMicEnabled });
      await sendCommand(8, isMicEnabled ? 1 : 0);
    });
  }

  // Settings Modal: Video Toggle
  const toggleVideo = document.getElementById('toggle-video');
  if (toggleVideo) {
    toggleVideo.addEventListener('change', () => {
      const isVideoActive = toggleVideo.checked;
      if (!isVideoActive) {
        liveStreamImg.style.visibility = 'hidden';
        placeholderBox.style.display = 'flex';
        const h3 = placeholderBox.querySelector('h3');
        const p = placeholderBox.querySelector('p');
        if (h3) h3.textContent = 'Transmisión de Video Desactivada';
        if (p) p.textContent = 'Activa el interruptor en Ajustes para reanudar el video';
        showToast('Transmisión de video desactivada');
      } else {
        liveStreamImg.style.visibility = 'visible';
        if (isConnected) {
          placeholderBox.style.display = 'none';
          liveStreamImg.style.display = 'block';
        }
        showToast('Transmisión de video activada');
      }
    });
  }

  // Settings Modal: Audio Toggle
  const toggleAudio = document.getElementById('toggle-audio');
  if (toggleAudio) {
    toggleAudio.checked = isMicEnabled;
    toggleAudio.addEventListener('change', async () => {
      isMicEnabled = toggleAudio.checked;
      if (btnMic) btnMic.classList.toggle('muted', !isMicEnabled);
      saveCurrentConfig({ isMicEnabled });
      await sendCommand(8, isMicEnabled ? 1 : 0);
      showToast(isMicEnabled ? 'Transmisión de audio activada' : 'Transmisión de audio silenciada');
    });
  }

  // Settings Modal: Connection Mode Toggle (USB / WiFi)
  const settingsModeToggle = document.getElementById('settings-mode-toggle');
  if (settingsModeToggle) {
    settingsModeToggle.addEventListener('click', async () => {
      const curDev = (lastDevicesList || []).find(d => d.id === activeCamId);
      if (!curDev) {
        showToast('ℹ️ Esperando conexión de dispositivos...');
        return;
      }
      const wantUsb = !curDev.isUsb;
      if (wantUsb) {
        showToast('Cambiando a modo Cable USB...');
        await sendCommand(11, 1);
      } else {
        showToast('Cambiando a modo Wi-Fi...');
        await sendCommand(11, 0);
      }
      setTimeout(pollStatus, 400);
    });
  }

  // Mirror Button (Espejar Video Horizontalmente)
  if (btnMirror) {
    btnMirror.addEventListener('click', async () => {
      isMirrored = !isMirrored;
      btnMirror.classList.toggle('active-cyan', isMirrored);
      saveCurrentConfig({ isMirrored });
      applyVideoTransform();
      await sendCommand(12, isMirrored ? 1 : 0);
    });
  }

  // Rotate 180 Button (Invertir Video)
  if (btnRotate180) {
    btnRotate180.addEventListener('click', () => {
      manualRotation = (manualRotation + 180) % 360;
      btnRotate180.classList.toggle('active-cyan', manualRotation !== 0);
      saveCurrentConfig({ manualRotation });
      applyVideoTransform();
    });
  }

  // Dim Screen Button (Atenuación de pantalla en móvil)
  if (btnDimScreen) {
    btnDimScreen.addEventListener('click', async () => {
      isDimScreenActive = !isDimScreenActive;
      btnDimScreen.classList.toggle('active-dim', isDimScreenActive);
      btnDimScreen.title = isDimScreenActive
        ? 'Atenuar pantalla ACTIVA en móvil (Clic para restaurar brillo)'
        : 'Atenuar pantalla (Brillo mínimo del móvil)';
      saveCurrentConfig({ isDimScreenActive });
      await sendCommand(10, isDimScreenActive ? 1 : 0);
    });
  }

  // ISO Slider
  if (sliderIso) {
    sliderIso.addEventListener('input', async (e) => {
      const idx = parseInt(e.target.value);
      const val = ISO_VALUES[idx];
      if (valIso) valIso.textContent = val === -1 ? 'Auto' : `ISO ${val}`;
      saveCurrentConfig({ isoIndex: idx });
      await sendCommand(3, val);
    });
  }

  // EV Slider
  if (sliderEv) {
    sliderEv.addEventListener('input', async (e) => {
      const val = parseInt(e.target.value);
      if (valEv) valEv.textContent = val === 0 ? '0.0 EV' : (val > 0 ? `+${val * 0.5} EV` : `${val * 0.5} EV`);
      saveCurrentConfig({ evValue: val });
      await sendCommand(5, val);
    });
  }

  // Shutter Slider
  if (sliderShutter) {
    sliderShutter.addEventListener('input', async (e) => {
      const idx = parseInt(e.target.value);
      const item = SHUTTER_VALUES[idx];
      if (valShutter && item) valShutter.textContent = item.label;
      saveCurrentConfig({ shutterIndex: idx });
      await sendCommand(4, 0, item.ns);
    });
  }

  // White Balance Slider
  if (sliderWb) {
    sliderWb.addEventListener('input', async (e) => {
      const idx = parseInt(e.target.value);
      if (valWb) valWb.textContent = WB_LABELS[idx];
      saveCurrentConfig({ wbIndex: idx });
      await sendCommand(6, WB_MODES[idx]);
    });
  }

  // OBS Studio URL Copy Button
  const btnCopyObs = document.getElementById('btn-copy-obs');
  const inputObsUrl = document.getElementById('input-obs-url');
  if (btnCopyObs) {
    btnCopyObs.addEventListener('click', () => {
      if (inputObsUrl) {
        navigator.clipboard.writeText(inputObsUrl.value).then(() => {
          const orig = btnCopyObs.textContent;
          btnCopyObs.textContent = '✓ ¡Copiada!';
          btnCopyObs.style.background = 'var(--accent-green)';
          setTimeout(() => {
            btnCopyObs.textContent = orig;
            btnCopyObs.style.background = '';
          }, 1500);
        });
      }
    });
  }

  // Focus Toggle & Slider
  if (btnAfToggle) {
    btnAfToggle.addEventListener('click', async () => {
      isAutoAF = !isAutoAF;
      btnAfToggle.classList.toggle('active', isAutoAF);
      btnAfToggle.textContent = isAutoAF ? 'AF Auto' : 'Manual';
      if (sliderFocus) sliderFocus.disabled = isAutoAF;
      saveCurrentConfig({ isAutoAF });
      if (isAutoAF) {
        await sendCommand(7, 0, 0, 0.0);
      } else {
        const dist = (sliderFocus ? sliderFocus.value : 0) / 100.0;
        await sendCommand(7, 1, 0, dist);
      }
    });
  }

  if (sliderFocus) {
    sliderFocus.addEventListener('input', async (e) => {
      if (!isAutoAF) {
        const val = parseInt(e.target.value);
        saveCurrentConfig({ focusValue: val });
        await sendCommand(7, 1, 0, val / 100.0);
      }
    });
  }

  // Windows-Style Microphone Gain (dB) Slider
  const sliderMicGain = document.getElementById('slider-mic-gain');
  const valMicGain = document.getElementById('val-mic-gain');
  if (sliderMicGain) {
    sliderMicGain.addEventListener('input', async (e) => {
      const val = parseFloat(e.target.value);
      micGainDb = val;
      if (valMicGain) {
        valMicGain.textContent = val > 0 ? `+${val.toFixed(1)} dB` : `${val.toFixed(1)} dB`;
      }
      saveCurrentConfig({ micGainDb: val });
      try {
        await fetch(`${API_BASE}/api/mic/gain?cam=${activeCamId}&db=${val}`, { method: 'POST' });
      } catch (err) {}
    });
  }

  // Microphone Mode Buttons & Settings Modal Toggle
  const btnMicModeMain = document.getElementById('btn-mic-mode-main');
  const btnMicModeAmbient = document.getElementById('btn-mic-mode-ambient');
  const toggleAmbientModal = document.getElementById('toggle-audio-ambient-mode');
  if (btnMicModeMain) {
    btnMicModeMain.addEventListener('click', () => setMicAmbientMode(false));
  }
  if (btnMicModeAmbient) {
    btnMicModeAmbient.addEventListener('click', () => setMicAmbientMode(true));
  }
  if (toggleAmbientModal) {
    toggleAmbientModal.addEventListener('change', (e) => setMicAmbientMode(e.target.checked));
  }

  // Force Rescan / Device Discovery Button
  const btnRescan = document.getElementById('btn-rescan');
  if (btnRescan) {
    btnRescan.addEventListener('click', async () => {
      const icon = btnRescan.querySelector('.rescan-icon');
      if (icon) icon.classList.add('spinning');
      unlinkedCamIds.clear();
      showToast('Buscando dispositivos USB y Wi-Fi...');
      try {
        await fetch(`${API_BASE}/api/rescan`, { method: 'POST' });
      } catch (e) {}
      setTimeout(() => {
        if (icon) icon.classList.remove('spinning');
        showToast('✓ Búsqueda de dispositivos completada');
        pollStatus();
      }, 800);
    });
  }


  // Initialize modal dialogs
  setupModals();

  // Initial load
  applyActiveConfigToUI(false);

  // Setup Projector System
  setupProjectorEvents();
}

let currentSmoothedAudioLevel = 0;
let currentPeakHoldLevel = 0;
let peakHoldDecayFrames = 0;
let isFastPollingAudio = false;

function renderAudioMeter(lvl, peakVal) {
  const vuFill = document.getElementById('vu-meter-fill');
  const vuPeak = document.getElementById('vu-meter-peak');
  const valAudioLevel = document.getElementById('val-audio-level');
  const audioMeterIcon = document.getElementById('audio-meter-icon');

  const effectiveLvl = isMicEnabled ? Math.min(100, Math.max(0, lvl)) : 0;
  const effectivePeak = isMicEnabled ? Math.min(100, Math.max(0, peakVal !== undefined ? peakVal : lvl)) : 0;

  if (vuFill) {
    vuFill.style.width = `${effectiveLvl}%`;
    if (!isMicEnabled) {
      vuFill.style.opacity = '0.3';
    } else {
      vuFill.style.opacity = '1';
    }
  }

  if (vuPeak) {
    if (isMicEnabled && effectivePeak > 2) {
      vuPeak.style.display = 'block';
      vuPeak.style.left = `${Math.min(99, effectivePeak)}%`;
    } else {
      vuPeak.style.display = 'none';
    }
  }

  if (valAudioLevel) {
    if (!isMicEnabled) {
      valAudioLevel.textContent = 'Mute';
      valAudioLevel.style.color = 'var(--text-muted)';
    } else {
      valAudioLevel.textContent = `${effectiveLvl}%`;
      if (effectiveLvl > 80) {
        valAudioLevel.style.color = 'var(--accent-red)';
      } else if (effectiveLvl > 50) {
        valAudioLevel.style.color = '#eab308';
      } else if (effectiveLvl > 0) {
        valAudioLevel.style.color = 'var(--color-light-green)';
      } else {
        valAudioLevel.style.color = 'var(--text-muted)';
      }
    }
  }

  if (audioMeterIcon) {
    audioMeterIcon.textContent = isMicEnabled ? '🎙️' : '🔇';
  }
}

async function fastPollAudioLevel() {
  if (isFastPollingAudio) return;
  isFastPollingAudio = true;
  try {
    if (!isConnected || !isMicEnabled) {
      if (currentSmoothedAudioLevel > 0) {
        currentSmoothedAudioLevel = Math.max(0, Math.round(currentSmoothedAudioLevel * 0.7));
      }
      currentPeakHoldLevel = Math.max(0, Math.round(currentPeakHoldLevel * 0.7));
      renderAudioMeter(currentSmoothedAudioLevel, currentPeakHoldLevel);
      return;
    }
    const res = await fetch(`${API_BASE}/api/audio_level?cam=${activeCamId}`);
    if (res.ok) {
      const data = await res.json();
      const peak = data.level !== undefined ? data.level : 0;
      if (peak >= currentSmoothedAudioLevel) {
        currentSmoothedAudioLevel = peak;
      } else {
        currentSmoothedAudioLevel = Math.max(0, Math.round(currentSmoothedAudioLevel * 0.85));
      }

      // Windows-style Peak Hold logic
      if (peak >= currentPeakHoldLevel) {
        currentPeakHoldLevel = peak;
        peakHoldDecayFrames = 15; // Hold peak for ~500ms (15 frames at 33ms)
      } else if (peakHoldDecayFrames > 0) {
        peakHoldDecayFrames--;
      } else {
        currentPeakHoldLevel = Math.max(currentSmoothedAudioLevel, Math.round(currentPeakHoldLevel * 0.92));
      }

      renderAudioMeter(currentSmoothedAudioLevel, currentPeakHoldLevel);
    }
  } catch (e) {
  } finally {
    isFastPollingAudio = false;
  }
}

// ========================================================
// FULLSCREEN MONITOR PROJECTOR SYSTEM
// ========================================================
function setupProjectorEvents() {
  const btnProjector = document.getElementById('btn-projector');
  const projectorDropdown = document.getElementById('projector-dropdown');
  const displaysList = document.getElementById('projector-displays-list');
  const btnClose = document.getElementById('btn-projector-close');
  const activeDot = document.getElementById('projector-active-dot');

  if (!btnProjector || !projectorDropdown || !displaysList) return;

  if (!window.boulecam || !window.boulecam.getDisplays) {
    btnProjector.style.display = 'none';
    return;
  }

  let isDropdownOpen = false;
  let activeDisplayId = null;

  async function updateProjectorStateUI(state) {
    if (!state) {
      try {
        state = await window.boulecam.getProjectorState();
      } catch (e) {
        state = { active: false };
      }
    }
    const isActive = !!(state && state.active);
    activeDisplayId = isActive ? state.displayId : null;

    btnProjector.classList.toggle('active', isActive);
    if (activeDot) activeDot.style.display = isActive ? 'inline-block' : 'none';
    if (btnClose) btnClose.style.display = isActive ? 'block' : 'none';
  }

  async function renderDisplaysMenu() {
    displaysList.innerHTML = '<div style="padding:10px;text-align:center;color:#94a3b8;font-size:0.75rem;">Detectando pantallas...</div>';
    try {
      const displays = await window.boulecam.getDisplays();
      const state = await window.boulecam.getProjectorState();
      await updateProjectorStateUI(state);

      if (!displays || displays.length === 0) {
        displaysList.innerHTML = '<div style="padding:10px;text-align:center;color:#94a3b8;font-size:0.75rem;">No se detectaron pantallas.</div>';
        return;
      }

      displaysList.innerHTML = '';
      displays.forEach((d) => {
        const item = document.createElement('div');
        item.className = 'projector-display-item';
        const isCurrentActive = activeDisplayId === d.id;
        if (isCurrentActive) {
          item.classList.add('active-projector');
        }

        const subInfo = (d.screenNumber && !d.name.startsWith('Pantalla '))
          ? `Pantalla ${d.screenNumber} • ${d.resolution}`
          : d.resolution;

        item.innerHTML = `
          <div class="display-info">
            <div class="display-title">
              <span>🖥️</span>
              <span>${d.name}</span>
            </div>
            <div class="display-res">${subInfo}</div>
          </div>
          <span class="display-badge">${isCurrentActive ? 'PROYECTANDO' : (d.isPrimary ? 'Principal' : 'Monitor')}</span>
        `;

        item.addEventListener('click', async (e) => {
          e.stopPropagation();
          projectorDropdown.style.display = 'none';
          isDropdownOpen = false;
          try {
            const res = await window.boulecam.toggleProjector({ displayId: d.id, camId: activeCamId });
            await updateProjectorStateUI(res);
            if (res.active) {
              showToast(`🖥️ Proyectando en ${d.name} a pantalla completa (ESC para salir)`);
            } else {
              showToast(`⏹️ Proyección finalizada`);
            }
          } catch (err) {
            console.error('Error toggling projector:', err);
          }
        });

        displaysList.appendChild(item);
      });
    } catch (err) {
      displaysList.innerHTML = '<div style="padding:10px;color:#f87171;font-size:0.75rem;">Error al leer pantallas.</div>';
    }
  }

  btnProjector.addEventListener('click', (e) => {
    e.stopPropagation();
    isDropdownOpen = !isDropdownOpen;
    projectorDropdown.style.display = isDropdownOpen ? 'block' : 'none';
    if (isDropdownOpen) {
      renderDisplaysMenu();
    }
  });

  if (btnClose) {
    btnClose.addEventListener('click', async (e) => {
      e.stopPropagation();
      projectorDropdown.style.display = 'none';
      isDropdownOpen = false;
      if (activeDisplayId !== null) {
        const res = await window.boulecam.toggleProjector({ displayId: activeDisplayId, camId: activeCamId });
        await updateProjectorStateUI(res);
        showToast('⏹️ Proyección detenida');
      }
    });
  }

  projectorDropdown.addEventListener('click', (e) => {
    e.stopPropagation();
  });

  // Cerrar menú al hacer clic fuera
  document.addEventListener('click', (e) => {
    if (isDropdownOpen && !btnProjector.contains(e.target) && !projectorDropdown.contains(e.target)) {
      projectorDropdown.style.display = 'none';
      isDropdownOpen = false;
    }
  });

  if (window.boulecam.onProjectorStateChanged) {
    window.boulecam.onProjectorStateChanged((state) => {
      updateProjectorStateUI(state);
    });
  }

  updateProjectorStateUI();
}

// Start polling
setInterval(pollStatus, 500);
setInterval(fastPollAudioLevel, 33);
setupEvents();
startStreamingLoop();
pollStatus();
fastPollAudioLevel();


// Dibujado de los controles del sensor. Lo comparten la app del teléfono y la página del control remoto.
import { clampAndStepValue, formatSensorValue } from './config.js';
import { NON_SENSOR_KEYS } from './remote.js';

export const EXCLUDED_SENSOR_KEYS = NON_SENSOR_KEYS;

const KNOWN_CAPABILITY_LABELS = {
  whiteBalanceMode: 'Balance de blancos',
  colorTemperature: 'Temperatura de color',
  exposureMode: 'Modo de exposición',
  exposureTime: 'Tiempo de exposición',
  iso: 'ISO',
  exposureCompensation: 'Compensación EV',
  focusMode: 'Modo de enfoque',
  focusDistance: 'Distancia de enfoque',
  zoom: 'Zoom',
  torch: 'Linterna',
  pan: 'Pan',
  tilt: 'Tilt',
  brightness: 'Brillo',
  contrast: 'Contraste',
  saturation: 'Saturación',
  sharpness: 'Nitidez',
};

const KNOWN_MODE_LINKS = {
  colorTemperature: 'whiteBalanceMode',
  exposureTime: 'exposureMode',
  iso: 'exposureMode',
  focusDistance: 'focusMode',
};

export function formatCapabilityLabel(key) {
  if (Object.prototype.hasOwnProperty.call(KNOWN_CAPABILITY_LABELS, key)) {
    return KNOWN_CAPABILITY_LABELS[key];
  }
  const spaced = String(key || '')
    .replace(/([A-Z])/g, ' $1')
    .replace(/[_-]+/g, ' ')
    .trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : key;
}

export function resolveModeKeyForCapability(key, capabilities = {}) {
  if (Object.prototype.hasOwnProperty.call(KNOWN_MODE_LINKS, key)) {
    const linked = KNOWN_MODE_LINKS[key];
    if (Array.isArray(capabilities[linked]) && capabilities[linked].length > 0) {
      return linked;
    }
  }
  if (key.endsWith('Distance') || key.endsWith('Temperature') || key === 'iso' || key === 'exposureTime') {
    const prefix = key.startsWith('whiteBalance')
      ? 'whiteBalanceMode'
      : key.startsWith('exposure') || key === 'iso'
      ? 'exposureMode'
      : key.startsWith('focus')
      ? 'focusMode'
      : null;
    if (prefix && Array.isArray(capabilities[prefix]) && capabilities[prefix].length > 0) {
      return prefix;
    }
  }
  return null;
}

// Rango de un control numérico según las capacidades ACTUALES del sensor
function rangeInfo(key, cap) {
  const min = cap.min;
  const max = cap.max;
  const step = typeof cap.step === 'number' && cap.step > 0 ? cap.step : 1;
  const useLog = key === 'exposureTime' && min > 0 && max / min > 100;
  return { min, max, step, useLog };
}

function posToValue(r, p) {
  return r.useLog ? r.min * Math.pow(r.max / r.min, p / 1000) : p;
}

function valueToPos(r, v) {
  return r.useLog ? (1000 * Math.log(Math.max(v, r.min) / r.min)) / Math.log(r.max / r.min) : v;
}

function applyRangeAttrs(rangeInput, numberInput, r) {
  if (rangeInput) {
    rangeInput.min = r.useLog ? '0' : String(r.min);
    rangeInput.max = r.useLog ? '1000' : String(r.max);
    rangeInput.step = r.useLog ? '1' : String(r.step);
  }
  if (numberInput) {
    numberInput.min = String(r.min);
    numberInput.max = String(r.max);
    numberInput.step = String(r.step);
  }
}

export function renderSensorControls(
  capabilities,
  settings,
  onControlCommit,
  onModeToggle,
  liveSettings,
  container = document.getElementById('sensor-controls-container')
) {
  if (!container) return;

  const caps = capabilities && typeof capabilities === 'object' ? capabilities : {};
  const currSettings = settings && typeof settings === 'object' ? settings : {};

  const existingRows = new Map();
  Array.from(container.children).forEach((row) => {
    if (row.dataset && row.dataset.capabilityKey) {
      existingRows.set(row.dataset.capabilityKey, row);
    }
  });

  const processedKeys = new Set();

  for (const [key, cap] of Object.entries(caps)) {
    if (EXCLUDED_SENSOR_KEYS.has(key)) continue;
    if (cap === undefined || cap === null) continue;
    processedKeys.add(key);

    const isModeArray = Array.isArray(cap);
    const linkedModeKey = !isModeArray ? resolveModeKeyForCapability(key, caps) : null;
    const supportedModes = linkedModeKey && Array.isArray(caps[linkedModeKey]) ? caps[linkedModeKey] : [];

    let row = existingRows.get(key);
    let rangeInput, numberInput, boolCheckbox, selectEl;

    if (!row) {
      row = document.createElement('div');
      row.className = 'sensor-control-row';
      row.dataset.capabilityKey = key;

      const labelEl = document.createElement('span');
      labelEl.textContent = formatCapabilityLabel(key);
      row.appendChild(labelEl);
      
      const spacer = document.createElement('span');
      row.appendChild(spacer);

      if (typeof cap === 'object' && !isModeArray && typeof cap.min === 'number' && typeof cap.max === 'number') {
        const range = rangeInfo(key, cap);
        row.__range = range;

        rangeInput = document.createElement('input');
        rangeInput.type = 'range';
        rangeInput.dataset.role = 'range-input';

        numberInput = document.createElement('input');
        numberInput.type = 'number';
        numberInput.dataset.role = 'number-input';

        applyRangeAttrs(rangeInput, numberInput, range);

        rangeInput.addEventListener('input', () => {
          const r = row.__range;
          const val = clampAndStepValue(posToValue(r, Number(rangeInput.value)), r.min, r.max, r.step);
          numberInput.value = formatSensorValue(val, r.step);
          if (typeof onControlCommit === 'function') onControlCommit(key, val, 'range');
        });

        numberInput.addEventListener('input', () => {
          const r = row.__range;
          const n = Number(numberInput.value);
          if (numberInput.value.trim() !== '' && Number.isFinite(n) && n >= r.min && n <= r.max) {
            rangeInput.value = String(valueToPos(r, n));
          }
        });

        const commitNumberInput = () => {
          const r = row.__range;
          const rawNum = Number(numberInput.value);
          const fallback = posToValue(r, Number(rangeInput.value)) || r.min;
          const clamped = clampAndStepValue(Number.isFinite(rawNum) ? rawNum : fallback, r.min, r.max, r.step);
          numberInput.value = formatSensorValue(clamped, r.step);
          rangeInput.value = String(valueToPos(r, clamped));
          if (typeof onControlCommit === 'function') onControlCommit(key, clamped, 'number');
        };
        numberInput.addEventListener('change', commitNumberInput);

        row.appendChild(rangeInput);
        row.appendChild(numberInput);
      } else if (typeof cap === 'boolean') {
        boolCheckbox = document.createElement('input');
        boolCheckbox.type = 'checkbox';
        boolCheckbox.dataset.role = 'bool-checkbox';
        boolCheckbox.addEventListener('change', () => {
          if (typeof onControlCommit === 'function') {
            onControlCommit(key, boolCheckbox.checked, 'range');
          }
        });
        row.appendChild(boolCheckbox);
        row.appendChild(document.createElement('span'));
      } else if (isModeArray) {
        selectEl = document.createElement('select');
        selectEl.dataset.role = 'select-input';
        cap.forEach((optVal) => {
          const opt = document.createElement('option');
          opt.value = String(optVal);
          opt.textContent = String(optVal);
          selectEl.appendChild(opt);
        });
        selectEl.addEventListener('change', () => {
          if (typeof onModeToggle === 'function') {
            onModeToggle(key, selectEl.value);
          } else if (typeof onControlCommit === 'function') {
            onControlCommit(key, selectEl.value, 'number');
          }
        });
        row.appendChild(selectEl);
        row.appendChild(document.createElement('span'));
      }

      container.appendChild(row);
    } else {
      rangeInput = row.querySelector('[data-role="range-input"]');
      numberInput = row.querySelector('[data-role="number-input"]');
      boolCheckbox = row.querySelector('[data-role="bool-checkbox"]');
      selectEl = row.querySelector('[data-role="select-input"]');
    }

    let isAutoActive = false;
    if (linkedModeKey && supportedModes.length > 0) {
      const currentModeVal = currSettings[linkedModeKey];
      isAutoActive = currentModeVal !== undefined && currentModeVal !== 'manual' && currentModeVal !== 'none';
    }

    if (typeof cap === 'object' && !isModeArray && typeof cap.min === 'number' && typeof cap.max === 'number') {
      const range = rangeInfo(key, cap);
      const { min, max, step } = range;
      const prev = row.__range;
      if (!prev || prev.min !== min || prev.max !== max || prev.step !== step) {
        applyRangeAttrs(rangeInput, numberInput, range);   // las capacidades cambiaron: se adopta el rango nuevo
      }
      row.__range = range;
      const initialRaw = typeof currSettings[key] === 'number' ? currSettings[key] : min;
      const initialVal = clampAndStepValue(initialRaw, min, max, step);

      if (rangeInput && document.activeElement !== rangeInput) {
        rangeInput.value = String(valueToPos(range, initialVal));
      }
      if (numberInput && document.activeElement !== numberInput) {
        numberInput.value = formatSensorValue(initialVal, step);
        if (key === 'exposureTime') {
          const sec = initialVal * 0.0001;
          row.children[1].textContent = sec >= 1 ? `${sec.toFixed(1)} s` : `1/${Math.round(1 / sec)} s`;
        }
      }
      if (key === 'colorTemperature' && row.children[1]) {
        // El sensor puede aplicar un valor cercano al pedido: se muestra el real
        const live = liveSettings && typeof liveSettings.colorTemperature === 'number' ? liveSettings.colorTemperature : 0;
        const manualWb = currSettings.whiteBalanceMode === 'manual';
        row.children[1].textContent = manualWb && live > 0 && Math.abs(live - initialVal) >= 1 ? `aplicado ${Math.round(live)} K` : '';
      }

      const isInputsDisabled = isAutoActive || (linkedModeKey && !supportedModes.includes('manual'));
      if (rangeInput) rangeInput.disabled = isInputsDisabled;
      if (numberInput) numberInput.disabled = isInputsDisabled;
      row.classList.toggle('sensor-control-row--disabled', isInputsDisabled);
    } else if (typeof cap === 'boolean') {
      if (boolCheckbox) {
        boolCheckbox.checked = Boolean(currSettings[key]);
      }
    } else if (isModeArray) {
      if (selectEl) {
        const cur = currSettings[key];
        if (cur !== undefined && cap.map(String).includes(String(cur))) {
          selectEl.value = String(cur);
        }
      }
    }
  }

  for (const [key, row] of existingRows.entries()) {
    if (!processedKeys.has(key)) {
      row.remove();
    }
  }
}